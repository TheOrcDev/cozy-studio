import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

// Hosted Storage Mirror (ADR 0023). Every instance keeps the Studio Data Folder and Output Folder
// at the same absolute paths under HOSTED_ROOT, so paths stored in Postgres stay valid everywhere.
// Files are downloaded from object storage when first read and uploaded after they change. Only
// files this instance has seen can be deleted remotely: a file missing locally is merely not
// downloaded yet.
// An instance's disk is small and fixed, while the bucket is not, so once local images pass a budget
// the least recently used ones that are already uploaded are dropped and downloaded again on demand.
// The disk's real free space is checked too (its size is not documented and may be smaller than the
// budget), and trimming does not wait for a whole sync: a busy instance's sync can outlast the
// platform's 15 minute limit for background work and be stopped before it gets to the end.

const EXCLUDED_SEGMENTS = ['/.studio/logs/', '/logs/history/'];
const EXCLUDED_SUFFIXES = ['.tmp', '.partial', '.sqlite', '.sqlite-wal', '.sqlite-shm'];
const MTIME_METADATA = 'cozy-mtime-ms';
// A copy written this recently may not be in a listing yet, so its absence proves nothing.
const LISTING_GRACE_MS = 10_000;
// A file found missing is believed missing this long; then it is asked for again. A new image
// written on another instance can be missing for a while until that instance uploads it.
const MISSING_TTL_MS = 30_000;
// Only images are dropped: every read of one hydrates it first. Studio state stays.
const EVICTABLE_SUFFIXES = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const PINNED_SEGMENTS = ['/.studio/'];
const DEFAULT_LOCAL_BUDGET_BYTES = 256 * 1024 * 1024;
// Free space to keep on the disk: a quarter of a small one, between these bounds.
const MIN_FREE_BYTES = 96 * 1024 * 1024;
const MAX_FREE_BYTES = 512 * 1024 * 1024;
const FREE_SHARE = 0.25;
// A copy read this recently may be in use by a job under way; making room never takes it.
const IN_USE_MS = 2 * 60 * 1000;
// One sync stops starting uploads after this long; what is left goes in the next one.
const DEFAULT_SYNC_TIME_BOX_MS = 8 * 60 * 1000;
const TRANSFER_CONCURRENCY = 8;

interface MirroredFile {
  size: number;
  mtimeMs: number;
}

export interface DiskSpace {
  free: number;
  total: number;
}

/** The disk under a folder, or null where the platform cannot tell. */
export function diskSpaceAt(directory: string): DiskSpace | null {
  try {
    const stats = statfsSync(directory);
    return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
  } catch {
    return null;
  }
}

export interface LibraryMirror {
  readonly root: string;
  /** Downloads the file if this instance does not have it yet. Returns whether it exists now. */
  hydrate(filePath: string): Promise<boolean>;
  hydrateAll(filePaths: Iterable<string | null | undefined>): Promise<void>;
  /**
   * Brings the folders directly under a root-relative prefix up to date with object storage, one
   * manifest file per folder. Downloads new or replaced manifests and the files beside the folders,
   * creates each folder's subfolders, and removes folders another instance deleted. A folder's other
   * files download when first read; when its manifest changes, local copies of them are dropped so
   * the next read gets the new ones. Returns how many folders and files changed.
   */
  hydrateFolders(prefix: string, manifestName: string): Promise<number>;
  /** Deletes every remote object under a root-relative prefix, including ones never downloaded. */
  removePrefix(prefix: string): Promise<number>;
  /** Remote size and mtime without downloading the file. */
  head(filePath: string): Promise<MirroredFile | null>;
  /** Whether the file exists locally or was seen remotely. */
  knownToExist(filePath: string): boolean;
  /**
   * Moves or deletes the remote copy of a file this instance does not hold, on the next sync.
   * Catalog archive, restore and purge call these, which cannot wait for object storage.
   */
  moveRemote(from: string, to: string): void;
  removeRemote(filePath: string): void;
  /** Uploads new or changed files and deletes remote copies of files removed here. */
  sync(): Promise<{ uploaded: number; deleted: number }>;
  /**
   * Drops uploaded images, least recently used first, until local images are within the budget and
   * the disk keeps its free reserve. Returns how many bytes went.
   */
  trim(): number;
  /** The disk's free and total bytes and the bytes of local images, for logs. */
  usage(): { disk: DiskSpace | null; images: number };
}

export function createLibraryMirror({
  root,
  bucket,
  client = new S3Client({ forcePathStyle: true }),
  localBudgetBytes = DEFAULT_LOCAL_BUDGET_BYTES,
  diskSpace = () => diskSpaceAt(root),
  syncTimeBoxMs = DEFAULT_SYNC_TIME_BOX_MS,
}: {
  root: string;
  bucket: string;
  client?: S3Client;
  /** Local bytes of images to keep before uploaded ones are dropped. */
  localBudgetBytes?: number;
  /** The disk's free and total bytes now; null when unknown (then only the budget applies). */
  diskSpace?: () => DiskSpace | null;
  /** How long one sync keeps starting uploads before leaving the rest for the next. */
  syncTimeBoxMs?: number;
}): LibraryMirror {
  const synced = new Map<string, MirroredFile>();
  const knownRemote = new Set<string>();
  const missingRemote = new Map<string, number>();
  // The remote copies this instance last downloaded, uploaded or listed, and when.
  const remoteEtags = new Map<string, { etag: string; seenAt: number }>();
  const rememberEtag = (key: string, etag: string | undefined) => {
    if (etag) remoteEtags.set(key, { etag, seenAt: Date.now() });
  };
  let syncing: Promise<{ uploaded: number; deleted: number }> | null = null;
  let syncAgain = false;
  // Remote moves and deletes in the order the catalog asked for them; a null target deletes.
  const pendingRemote: { from: string; to: string | null }[] = [];

  const keyFor = (filePath: string) => {
    const relative = path.relative(root, path.resolve(filePath));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join('/');
  };
  const pathFor = (key: string) => path.join(root, ...key.split('/'));
  const isMirrored = (filePath: string) => {
    const normalized = filePath.split(path.sep).join('/');
    return (
      !EXCLUDED_SEGMENTS.some((segment) => normalized.includes(segment)) &&
      !EXCLUDED_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
    );
  };

  const list = async (prefix: string, delimiter?: string) => {
    const folders: string[] = [];
    const files: { key: string; etag?: string }[] = [];
    let token: string | undefined;
    do {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- Each page needs the previous page's continuation token.
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          Delimiter: delimiter,
          ContinuationToken: token,
        }),
      );
      for (const folder of page.CommonPrefixes ?? [])
        if (folder.Prefix) folders.push(folder.Prefix);
      for (const object of page.Contents ?? []) {
        if (object.Key) files.push({ key: object.Key, etag: object.ETag });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return { folders, files };
  };

  const remoteEtag = async (key: string) => {
    try {
      const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return object.ETag ?? '';
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const download = async (key: string, filePath: string) => {
    try {
      const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const bytes = await object.Body?.transformToByteArray();
      if (!bytes) return false;
      // An empty stored image is one an outage emptied, not the image: it is missing, so a read
      // fails as missing rather than handing a provider an empty reference.
      if (bytes.length === 0 && isEvictable(key)) {
        missingRemote.set(key, Date.now());
        return false;
      }
      rememberEtag(key, object.ETag);
      mkdirSync(path.dirname(filePath), { recursive: true });
      // Written beside it and renamed into place, so a failed write (a full disk) never leaves a
      // short or empty copy that the next sync would upload over the stored one.
      const partial = `${filePath}.partial`;
      try {
        writeFileSync(partial, bytes);
        renameSync(partial, filePath);
      } catch (error) {
        rmSync(partial, { force: true });
        throw error;
      }
      // Thumbnail cache keys include the source mtime, so keep it stable across instances.
      const mtimeMs = Number(object.Metadata?.[MTIME_METADATA]);
      if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
        utimesSync(filePath, new Date(), new Date(mtimeMs));
      }
      const stat = statSync(filePath);
      synced.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs });
      knownRemote.add(key);
      // Reads can fill the disk between syncs: make room as soon as it runs short.
      if (diskShortfall() > 0) trim();
      return true;
    } catch (error) {
      if (isMissing(error)) {
        missingRemote.set(key, Date.now());
        return false;
      }
      throw error;
    }
  };

  const hydrate = async (filePath: string) => {
    readAt.set(filePath, Date.now());
    if (existsSync(filePath)) {
      // An empty image is a write that failed, not the image: read it again.
      const key = keyFor(filePath);
      if (!key || !isEvictable(key) || statSync(filePath).size > 0) return true;
      rmSync(filePath, { force: true });
      synced.delete(filePath);
    }
    const key = keyFor(filePath);
    if (!key || !isMirrored(filePath)) return false;
    // A file the catalog just moved here is still at its old key until the next sync.
    if (pendingRemote.some((operation) => operation.to === key)) await sync();
    const missingSince = missingRemote.get(key);
    if (missingSince && Date.now() - missingSince < 5_000) return false;
    return download(key, filePath);
  };

  const walk = (directory: string, files: string[]) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(entryPath, files);
      else if (entry.isFile() && isMirrored(entryPath)) files.push(entryPath);
    }
  };

  // The local copy is the one object storage holds: nothing in it waits to be uploaded.
  const isStoredCopy = (filePath: string) => {
    const local = statSync(filePath, { throwIfNoEntry: false });
    const previous = synced.get(filePath);
    return (
      !!local && !!previous && previous.size === local.size && previous.mtimeMs === local.mtimeMs
    );
  };

  // Drops stored copies under a folder; reads download them again. Returns how many went.
  const dropStoredCopies = (directory: string) => {
    const files: string[] = [];
    walk(directory, files);
    let dropped = 0;
    for (const filePath of files) {
      if (!isStoredCopy(filePath)) continue;
      rmSync(filePath, { force: true });
      synced.delete(filePath);
      dropped += 1;
    }
    return dropped;
  };

  // Keeps a file beside the folders current, unless this instance changed it and has not uploaded it.
  const refreshFile = async (key: string, etag: string | undefined) => {
    knownRemote.add(key);
    missingRemote.delete(key);
    const filePath = pathFor(key);
    const previous = remoteEtags.get(key)?.etag;
    if (previous === undefined) rememberEtag(key, etag);
    if (!existsSync(filePath)) return download(key, filePath);
    const replaced = previous !== undefined && etag !== undefined && previous !== etag;
    return replaced && isStoredCopy(filePath) && download(key, filePath);
  };

  const refreshFolder = async (folder: string, manifestName: string) => {
    const key = `${folder}${manifestName}`;
    const etag = await remoteEtag(key);
    // A folder without a manifest is still uploading or was left behind.
    if (etag === null) return { listed: false, changed: false };
    const filePath = pathFor(key);
    const current = existsSync(filePath);
    // This instance installed or changed the folder and has not uploaded it yet: its copy wins.
    if (current && !isStoredCopy(filePath)) return { listed: true, changed: false };
    if (current && remoteEtags.get(key)?.etag === etag) return { listed: true, changed: false };
    dropStoredCopies(pathFor(folder));
    removeEmptyDirectories(pathFor(folder));
    await download(key, filePath);
    // Subfolders exist locally even before their files are read, so optional layers are detected.
    for (const subfolder of (await list(folder, '/')).folders) {
      mkdirSync(pathFor(subfolder), { recursive: true });
    }
    return { listed: true, changed: true };
  };

  const isEvictable = (key: string) => {
    const lower = key.toLowerCase();
    return (
      EVICTABLE_SUFFIXES.some((suffix) => lower.endsWith(suffix)) &&
      !PINNED_SEGMENTS.some((segment) => `/${key}`.includes(segment))
    );
  };

  // The bytes still to free so the disk keeps its reserve, or 0.
  const diskShortfall = () => {
    const disk = diskSpace();
    if (!disk || disk.total <= 0) return 0;
    const reserve = Math.max(MIN_FREE_BYTES, Math.min(MAX_FREE_BYTES, disk.total * FREE_SHARE));
    return Math.max(0, reserve - disk.free);
  };

  // Each local copy's last read, so making room for the disk spares copies a job may be using.
  const readAt = new Map<string, number>();

  const evictBeyondBudget = (files: string[]) => {
    let total = 0;
    let freed = 0;
    let shortfall = diskShortfall();
    const now = Date.now();
    const candidates: { filePath: string; key: string; size: number; usedAt: number }[] = [];
    for (const filePath of files) {
      const stat = statSync(filePath, { throwIfNoEntry: false });
      const key = keyFor(filePath);
      if (!stat || !key || !isEvictable(key)) continue;
      total += stat.size;
      const previous = synced.get(filePath);
      // Only a copy that object storage already holds unchanged can go.
      if (!previous || previous.size !== stat.size || previous.mtimeMs !== stat.mtimeMs) continue;
      candidates.push({
        filePath,
        key,
        size: stat.size,
        // mtime, not atime: reading a file during upload refreshes atime on many filesystems.
        usedAt: Math.max(stat.mtimeMs, readAt.get(filePath) ?? 0),
      });
    }
    candidates.sort((left, right) => left.usedAt - right.usedAt);
    for (const candidate of candidates) {
      if (total <= localBudgetBytes && shortfall <= 0) break;
      // Past the budget the oldest go as before; for disk room only, copies in use stay.
      const inUse = now - (readAt.get(candidate.filePath) ?? 0) < IN_USE_MS;
      if (total <= localBudgetBytes && inUse) continue;
      rmSync(candidate.filePath, { force: true });
      readAt.delete(candidate.filePath);
      // Forget the local copy instead of treating it as a deletion, so sync keeps the remote one.
      synced.delete(candidate.filePath);
      knownRemote.add(candidate.key);
      missingRemote.delete(candidate.key);
      total -= candidate.size;
      shortfall -= candidate.size;
      freed += candidate.size;
    }
    return freed;
  };

  const trim = () => {
    const files: string[] = [];
    walk(root, files);
    return evictBeyondBudget(files);
  };

  // Sequential, so a file archived and restored before one sync moves twice in order.
  const applyPendingRemote = async () => {
    let deleted = 0;
    while (pendingRemote.length > 0) {
      const { from, to } = pendingRemote.shift()!;
      try {
        if (to) {
          // react-doctor-disable-next-line react-doctor/async-await-in-loop -- Moves apply in request order.
          const copy = await client.send(
            new CopyObjectCommand({
              Bucket: bucket,
              Key: to,
              CopySource: `${bucket}/${from.split('/').map(encodeURIComponent).join('/')}`,
              MetadataDirective: 'COPY',
            }),
          );
          rememberEtag(to, copy.CopyObjectResult?.ETag);
        }
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- Delete only after the copy.
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: from }));
        if (!to) deleted += 1;
      } catch (error) {
        // A source that is already gone has nothing to move; the catalog row is the truth.
        if (!isMissing(error)) throw error;
      }
      remoteEtags.delete(from);
      knownRemote.delete(from);
    }
    return deleted;
  };

  const syncOnce = async (deadline: number) => {
    const remoteDeleted = await applyPendingRemote();
    // Room first: what is already uploaded can go before anything new is read for upload.
    trim();
    // What this instance held before the walk: only those can have been deleted locally. A copy a
    // read downloads while this sync runs is missing from the walk but still in object storage.
    const held = new Set(synced.keys());
    const files: string[] = [];
    walk(root, files);
    const present = new Set(files);
    const changed: { filePath: string; key: string; size: number; mtimeMs: number }[] = [];
    let deleted = 0;
    for (const filePath of files) {
      const stat = statSync(filePath, { throwIfNoEntry: false });
      const key = keyFor(filePath);
      if (!stat || !key) continue;
      const previous = synced.get(filePath);
      if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) continue;
      // An empty image is a failed write; uploading it would replace the stored image with nothing.
      if (stat.size === 0 && isEvictable(key)) continue;
      changed.push({ filePath, key, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    let uploaded = 0;
    await eachLimited(changed, TRANSFER_CONCURRENCY, async ({ filePath, key, size, mtimeMs }) => {
      // Past the time box the rest waits for the next sync, so this one ends and trims.
      if (Date.now() > deadline) return;
      const put = await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: readFileSync(filePath),
          Metadata: { [MTIME_METADATA]: String(Math.floor(mtimeMs)) },
        }),
      );
      rememberEtag(key, put.ETag);
      synced.set(filePath, { size, mtimeMs });
      knownRemote.add(key);
      missingRemote.delete(key);
      uploaded += 1;
    });
    for (const filePath of [...synced.keys()]) {
      if (present.has(filePath) || !held.has(filePath) || existsSync(filePath)) continue;
      const key = keyFor(filePath);
      synced.delete(filePath);
      if (!key) continue;
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      knownRemote.delete(key);
      remoteEtags.delete(key);
      deleted += 1;
    }
    evictBeyondBudget(files.filter((filePath) => existsSync(filePath)));
    return {
      uploaded,
      deleted: deleted + remoteDeleted,
      finished: uploaded === changed.length,
    };
  };

  const sync = () => {
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = (async () => {
      const deadline = Date.now() + syncTimeBoxMs;
      let total = { uploaded: 0, deleted: 0 };
      do {
        syncAgain = false;
        const result = await syncOnce(deadline);
        total = {
          uploaded: total.uploaded + result.uploaded,
          deleted: total.deleted + result.deleted,
        };
        // Out of time: stop here; the next sync takes what is left.
        if (!result.finished || Date.now() > deadline) break;
      } while (syncAgain);
      return total;
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  };

  const queueRemote = (from: string, to: string | null) => {
    const fromKey = keyFor(from);
    const toKey = to === null ? null : keyFor(to);
    if (!fromKey || (to !== null && !toKey)) return;
    pendingRemote.push({ from: fromKey, to: toKey });
    missingRemote.delete(fromKey);
    if (toKey) {
      knownRemote.add(toKey);
      missingRemote.delete(toKey);
    }
  };

  return {
    root,
    hydrate,
    async hydrateAll(filePaths) {
      const unique = [...new Set([...filePaths].filter((item): item is string => !!item))];
      await Promise.all(unique.map((filePath) => hydrate(filePath)));
    },
    async hydrateFolders(prefix, manifestName) {
      const startedAt = Date.now();
      const { folders, files } = await list(prefix, '/');
      const listed = new Set<string>();
      let changed = 0;
      for (const { key, etag } of files) {
        listed.add(key);
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- Files beside the folders are a few small markers.
        if (await refreshFile(key, etag)) changed += 1;
      }
      const refreshed = await Promise.all(
        folders.map(async (folder) => ({
          key: `${folder}${manifestName}`,
          ...(await refreshFolder(folder, manifestName)),
        })),
      );
      for (const folder of refreshed) {
        if (folder.listed) listed.add(folder.key);
        if (folder.changed) changed += 1;
      }
      for (const [key, { seenAt }] of [...remoteEtags]) {
        if (!key.startsWith(prefix) || listed.has(key)) continue;
        if (seenAt > startedAt - LISTING_GRACE_MS) continue;
        const [name, rest] = key.slice(prefix.length).split('/', 2);
        if (rest !== undefined && rest !== manifestName) continue;
        remoteEtags.delete(key);
        knownRemote.delete(key);
        // A removed folder goes with every stored copy in it; a changed, unuploaded file stays.
        const target = pathFor(rest === undefined ? key : `${prefix}${name}`);
        if (rest === undefined) {
          if (!isStoredCopy(target)) continue;
          rmSync(target, { force: true });
          synced.delete(target);
          changed += 1;
        } else {
          changed += dropStoredCopies(target);
          removeEmptyDirectories(target);
        }
      }
      return changed;
    },
    async removePrefix(prefix) {
      const { files } = await list(prefix);
      await eachLimited(files, TRANSFER_CONCURRENCY, async ({ key }) => {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        remoteEtags.delete(key);
        knownRemote.delete(key);
        synced.delete(pathFor(key));
      });
      return files.length;
    },
    async head(filePath) {
      const key = keyFor(filePath);
      if (!key) return null;
      try {
        const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        knownRemote.add(key);
        const mtimeMs = Number(object.Metadata?.[MTIME_METADATA]);
        return {
          size: Number(object.ContentLength ?? 0),
          mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
        };
      } catch {
        return null;
      }
    },
    knownToExist(filePath) {
      if (existsSync(filePath)) return true;
      const key = keyFor(filePath);
      if (!key) return false;
      if (knownRemote.has(key)) return true;
      const missingSince = missingRemote.get(key);
      return missingSince === undefined || Date.now() - missingSince >= MISSING_TTL_MS;
    },
    moveRemote: (from, to) => queueRemote(from, to),
    removeRemote: (filePath) => queueRemote(filePath, null),
    sync,
    trim,
    usage() {
      const files: string[] = [];
      walk(root, files);
      let images = 0;
      for (const filePath of files) {
        const key = keyFor(filePath);
        if (!key || !isEvictable(key)) continue;
        images += statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
      }
      return { disk: diskSpace(), images };
    },
  };
}

function isMissing(error: unknown) {
  const name = (error as { name?: string }).name;
  return name === 'NoSuchKey' || name === 'NotFound';
}

/** Removes the directory if nothing but empty directories is left in it. */
function removeEmptyDirectories(directory: string): boolean {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return false;
  }
  const empty = entries.every(
    (entry) => entry.isDirectory() && removeEmptyDirectories(path.join(directory, entry.name)),
  );
  if (empty) rmSync(directory, { recursive: true, force: true });
  return empty;
}

/** Runs `run` over every item with at most `limit` in flight. */
async function eachLimited<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- Each lane runs one transfer at a time.
      await run(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/** Removes leftovers of an earlier instance so nothing stale is uploaded as new. */
export function resetHostedRoot(root: string) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
}

export function thumbnailCacheKey(
  relativePath: string,
  size: number,
  mtimeMs: number,
  maxEdge: number,
) {
  return createHash('sha1')
    .update(`${relativePath}:${size}:${Math.floor(mtimeMs)}:${maxEdge}`)
    .digest('hex')
    .slice(0, 12);
}
