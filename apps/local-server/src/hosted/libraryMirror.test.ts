import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLibraryMirror } from './libraryMirror';

function fakeBucket() {
  const objects = new Map<string, { body: Uint8Array; etag: string }>();
  let version = 0;
  const client = {
    async send(command: unknown) {
      if (command instanceof ListObjectsV2Command) {
        const { Prefix: prefix = '', Delimiter: delimiter } = command.input;
        const folders = new Set<string>();
        const contents = [];
        for (const [key, object] of objects) {
          if (!key.startsWith(prefix)) continue;
          const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
          if (cut >= 0) folders.add(key.slice(0, cut + 1));
          else contents.push({ Key: key, ETag: object.etag, Size: object.body.length });
        }
        return {
          Contents: contents,
          CommonPrefixes: [...folders].map((folder) => ({ Prefix: folder })),
          IsTruncated: false,
        };
      }
      if (command instanceof HeadObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw Object.assign(new Error('missing'), { name: 'NotFound' });
        return { ETag: object.etag, ContentLength: object.body.length, Metadata: {} };
      }
      if (command instanceof GetObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return {
          ETag: object.etag,
          Metadata: {},
          Body: { transformToByteArray: async () => object.body },
        };
      }
      if (command instanceof PutObjectCommand) {
        const etag = `"${(version += 1)}"`;
        objects.set(command.input.Key!, { body: command.input.Body as Uint8Array, etag });
        return { ETag: etag };
      }
      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key!);
        return {};
      }
      if (command instanceof CopyObjectCommand) {
        const source = decodeURIComponent(command.input.CopySource!.split('/').slice(1).join('/'));
        const object = objects.get(source);
        if (!object) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        const etag = `"${(version += 1)}"`;
        objects.set(command.input.Key!, { body: object.body, etag });
        return { CopyObjectResult: { ETag: etag } };
      }
      throw new Error('Unexpected command');
    },
  };
  return { objects, client: client as unknown as S3Client };
}

// The machine running the tests has its own disk; only the disk tests fake one.
const noDisk = () => null;

const roots: string[] = [];
function instanceRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'cozy-mirror-'));
  roots.push(root);
  return root;
}

function write(root: string, key: string, content: string) {
  const filePath = path.join(root, ...key.split('/'));
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('hosted Library mirror', () => {
  it('follows style packs another instance installs, updates and removes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { objects, client } = fakeBucket();
    const rootA = instanceRoot();
    const rootB = instanceRoot();
    const a = createLibraryMirror({ root: rootA, bucket: 'test', client, diskSpace: noDisk });
    const b = createLibraryMirror({ root: rootB, bucket: 'test', client, diskSpace: noDisk });
    const refresh = () => b.hydrateFolders('Extensions/', 'extension.json');
    const pack = path.join(rootB, 'Extensions', 'cozy.pack-1');
    const runtime = path.join(pack, 'runtime.json');

    write(rootA, 'Extensions/.default-pack-offered', '{}');
    write(rootA, 'Extensions/cozy.pack-1/extension.json', '{"version":"1"}');
    write(rootA, 'Extensions/cozy.pack-1/runtime.json', '{"v":1}');
    write(rootA, 'Extensions/cozy.pack-1/cards/SP-1.webp', 'card');
    expect((await a.sync()).uploaded).toBe(4);
    // B takes the marker, the manifest and the folder layout; other files wait until read.
    expect(await refresh()).toBe(2);
    expect(readFileSync(path.join(pack, 'extension.json'), 'utf8')).toBe('{"version":"1"}');
    expect(existsSync(path.join(rootB, 'Extensions', '.default-pack-offered'))).toBe(true);
    expect(existsSync(path.join(pack, 'cards'))).toBe(true);
    expect(existsSync(path.join(pack, 'cards', 'SP-1.webp'))).toBe(false);
    expect(existsSync(runtime)).toBe(false);
    expect(await b.hydrate(runtime)).toBe(true);
    expect(await refresh()).toBe(0);

    // A new version replaces the manifest; B drops what it had read of the old one.
    write(rootA, 'Extensions/cozy.pack-1/extension.json', '{"version":"2.0"}');
    write(rootA, 'Extensions/cozy.pack-1/runtime.json', '{"v":2,"more":true}');
    expect((await a.sync()).uploaded).toBe(2);
    expect(await refresh()).toBe(1);
    expect(readFileSync(path.join(pack, 'extension.json'), 'utf8')).toBe('{"version":"2.0"}');
    expect(existsSync(runtime)).toBe(false);
    expect(await b.hydrate(runtime)).toBe(true);
    expect(readFileSync(runtime, 'utf8')).toBe('{"v":2,"more":true}');

    // B installs a pack it has not uploaded yet; A removes the first one, files it never read too.
    write(rootB, 'Extensions/cozy.pack-2/extension.json', '{"version":"1"}');
    rmSync(path.join(rootA, 'Extensions', 'cozy.pack-1'), { recursive: true });
    expect(await a.removePrefix('Extensions/cozy.pack-1/')).toBe(3);
    expect((await a.sync()).deleted).toBe(0);
    expect([...objects.keys()]).toEqual(['Extensions/.default-pack-offered']);
    // A removal this recent may be a listing that has not caught up yet.
    expect(await refresh()).toBe(0);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await refresh()).toBe(2);
    expect(existsSync(pack)).toBe(false);
    expect(existsSync(path.join(rootB, 'Extensions', 'cozy.pack-2', 'extension.json'))).toBe(true);
  });

  it('moves and deletes remote copies of images this instance never downloaded', async () => {
    const { objects, client } = fakeBucket();
    const encoder = new TextEncoder();
    objects.set('Library/assets/cat 1.png', { body: encoder.encode('cat'), etag: '"a"' });
    objects.set('Library/assets/dog.png', { body: encoder.encode('dog'), etag: '"b"' });
    const root = instanceRoot();
    const mirror = createLibraryMirror({ root, bucket: 'test', client, diskSpace: noDisk });
    const at = (key: string) => path.join(root, ...key.split('/'));

    // Archived and restored before one sync: both moves apply, in order.
    mirror.moveRemote(at('Library/assets/cat 1.png'), at('Library/.trash/assets/x-cat 1.png'));
    mirror.moveRemote(at('Library/.trash/assets/x-cat 1.png'), at('Library/assets/cat 1-2.png'));
    mirror.removeRemote(at('Library/assets/dog.png'));
    expect(mirror.knownToExist(at('Library/assets/cat 1-2.png'))).toBe(true);

    // A read of the new path waits for the move instead of missing the file.
    expect(await mirror.hydrate(at('Library/assets/cat 1-2.png'))).toBe(true);
    expect(readFileSync(at('Library/assets/cat 1-2.png'), 'utf8')).toBe('cat');
    expect([...objects.keys()]).toEqual(['Library/assets/cat 1-2.png']);

    // A source that is already gone is skipped.
    mirror.moveRemote(at('Library/assets/gone.png'), at('Library/.trash/assets/gone.png'));
    await expect(mirror.sync()).resolves.toEqual({ uploaded: 0, deleted: 0 });
  });

  it('drops uploaded images past the local budget but keeps them in object storage', async () => {
    const { objects, client } = fakeBucket();
    const root = instanceRoot();
    const mirror = createLibraryMirror({
      root,
      bucket: 'test',
      client,
      localBudgetBytes: 10,
      diskSpace: noDisk,
    });
    const older = path.join(root, 'Library', 'older.png');
    const newer = path.join(root, 'Library', 'newer.png');
    const packThumbnail = path.join(root, 'Extensions', 'cozy.pack-1', 'thumbnails', 'SP-1.webp');
    const notes = path.join(root, 'Library', 'notes.json');

    write(root, 'Library/older.png', 'older-0000');
    utimesSync(older, new Date(1_000), new Date(1_000));
    write(root, 'Extensions/cozy.pack-1/thumbnails/SP-1.webp', 'pack-thumb');
    utimesSync(packThumbnail, new Date(2_000), new Date(2_000));
    write(root, 'Library/newer.png', 'newer-0000');
    write(root, 'Library/notes.json', '{"note":"stays"}');

    expect(await mirror.sync()).toEqual({ uploaded: 4, deleted: 0 });
    // The least recently used images go, style pack thumbnails included; the newest and non-images stay.
    expect(existsSync(older)).toBe(false);
    expect(existsSync(packThumbnail)).toBe(false);
    expect(existsSync(newer)).toBe(true);
    expect(existsSync(notes)).toBe(true);
    expect(mirror.knownToExist(older)).toBe(true);

    // A dropped copy is not a deletion: the next sync leaves the remote copy alone.
    expect(await mirror.sync()).toEqual({ uploaded: 0, deleted: 0 });
    expect(objects.has('Library/older.png')).toBe(true);

    expect(await mirror.hydrate(older)).toBe(true);
    expect(readFileSync(older, 'utf8')).toBe('older-0000');
    expect(await mirror.hydrate(packThumbnail)).toBe(true);
  });

  it('makes room on a nearly full disk as soon as reads fill it, without waiting for a sync', async () => {
    const { objects, client } = fakeBucket();
    const encoder = new TextEncoder();
    objects.set('Library/a.png', { body: encoder.encode('aaaaaaaaaa'), etag: '"a"' });
    objects.set('Library/b.png', { body: encoder.encode('bbbbbbbbbb'), etag: '"b"' });
    const root = instanceRoot();
    // A 400 MB disk: the reserve is 100 MB. It reads as full once both images are down.
    let free = 200 * 1024 * 1024;
    const mirror = createLibraryMirror({
      root,
      bucket: 'test',
      client,
      diskSpace: () => ({ free, total: 400 * 1024 * 1024 }),
    });
    const a = path.join(root, 'Library', 'a.png');
    const b = path.join(root, 'Library', 'b.png');

    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await mirror.hydrate(a)).toBe(true);
    // Read three minutes ago, so no job is using it now.
    vi.setSystemTime(Date.now() + 3 * 60_000);
    free = 50 * 1024 * 1024;
    expect(await mirror.hydrate(b)).toBe(true);
    // The idle copy went to make room; the one just read for a job stays.
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
    expect(objects.has('Library/a.png')).toBe(true);
    expect(mirror.knownToExist(a)).toBe(true);
    expect(mirror.usage().disk?.free).toBe(free);
  });

  it('a sync that runs out of time stops starting uploads and leaves the rest for the next', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { objects, client } = fakeBucket();
    const slow = {
      async send(command: unknown) {
        // Each upload takes a minute of the time box.
        if (command instanceof PutObjectCommand) vi.setSystemTime(Date.now() + 60_000);
        return client.send(command as never);
      },
    } as unknown as S3Client;
    const root = instanceRoot();
    const mirror = createLibraryMirror({
      root,
      bucket: 'test',
      client: slow,
      syncTimeBoxMs: 90_000,
      diskSpace: noDisk,
    });
    for (let i = 0; i < 20; i += 1) write(root, `Library/image-${i}.png`, `image ${i}`);

    const first = await mirror.sync();
    expect(first.uploaded).toBeGreaterThan(0);
    expect(first.uploaded).toBeLessThan(20);
    // Each later sync takes up the rest, until everything is stored.
    let total = first.uploaded;
    let passes = 1;
    for (; passes < 20 && total < 20; passes += 1) total += (await mirror.sync()).uploaded;
    expect(passes).toBeGreaterThan(2);
    expect(total).toBe(20);
    expect(objects.size).toBe(20);
  });

  it('never uploads an empty image over the stored one, and reads an empty copy again', async () => {
    const { objects, client } = fakeBucket();
    const encoder = new TextEncoder();
    objects.set('Library/golden.png', { body: encoder.encode('golden-image'), etag: '"g"' });
    const root = instanceRoot();
    const mirror = createLibraryMirror({ root, bucket: 'test', client, diskSpace: noDisk });
    const golden = path.join(root, 'Library', 'golden.png');

    // A write that failed on a full disk left an empty file where the image goes.
    write(root, 'Library/golden.png', '');
    write(root, 'Library/fresh.png', '');
    expect((await mirror.sync()).uploaded).toBe(0);
    expect(new TextDecoder().decode(objects.get('Library/golden.png')!.body)).toBe('golden-image');
    expect(objects.has('Library/fresh.png')).toBe(false);

    // Reading it fetches the stored image instead of trusting the empty copy.
    expect(await mirror.hydrate(golden)).toBe(true);
    expect(readFileSync(golden, 'utf8')).toBe('golden-image');
  });

  it('keeps a stored image that a read downloads while a sync is running', async () => {
    const { objects, client } = fakeBucket();
    const encoder = new TextEncoder();
    objects.set('Library/reference.png', { body: encoder.encode('reference'), etag: '"r"' });
    // Uploads wait until the test lets them through, so the read lands mid-sync.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const gated = {
      async send(command: unknown) {
        if (command instanceof PutObjectCommand) await gate;
        return client.send(command as PutObjectCommand);
      },
    } as unknown as S3Client;
    const root = instanceRoot();
    const mirror = createLibraryMirror({ root, bucket: 'test', client: gated, diskSpace: noDisk });
    write(root, 'Library/new.png', 'new-image');

    const syncing = mirror.sync();
    // A job's reference downloads after the sync listed the disk.
    await vi.waitFor(() => expect(existsSync(path.join(root, 'Library', 'new.png'))).toBe(true));
    expect(await mirror.hydrate(path.join(root, 'Library', 'reference.png'))).toBe(true);
    release();
    await syncing;

    expect(objects.has('Library/reference.png')).toBe(true);
    expect(objects.has('Library/new.png')).toBe(true);
  });

  it('treats an image stored empty as missing instead of writing an empty copy', async () => {
    const { objects, client } = fakeBucket();
    objects.set('Library/emptied.png', { body: new Uint8Array(0), etag: '"e"' });
    const root = instanceRoot();
    const mirror = createLibraryMirror({ root, bucket: 'test', client, diskSpace: noDisk });
    const emptied = path.join(root, 'Library', 'emptied.png');
    expect(await mirror.hydrate(emptied)).toBe(false);
    expect(existsSync(emptied)).toBe(false);
    // Once the owner puts the image back, the next read after the missing window finds it.
    vi.useFakeTimers({ toFake: ['Date'] });
    objects.set('Library/emptied.png', { body: new TextEncoder().encode('back'), etag: '"b"' });
    vi.setSystemTime(Date.now() + 60_000);
    expect(await mirror.hydrate(emptied)).toBe(true);
    expect(readFileSync(emptied, 'utf8')).toBe('back');
  });

  it('leaves no partial file behind when a download cannot be written', async () => {
    const { objects, client } = fakeBucket();
    const encoder = new TextEncoder();
    objects.set('Library/big.png', { body: encoder.encode('big-image'), etag: '"b"' });
    const root = instanceRoot();
    const mirror = createLibraryMirror({ root, bucket: 'test', client, diskSpace: noDisk });
    const big = path.join(root, 'Library', 'big.png');
    // The folder is a file, so the write fails as a full disk would.
    write(root, 'Library/big.png.partial/x', 'blocker');
    await expect(mirror.hydrate(big)).rejects.toThrow();
    expect(existsSync(big)).toBe(false);
    await mirror.sync();
    expect(new TextDecoder().decode(objects.get('Library/big.png')!.body)).toBe('big-image');
  });

  it('believes a file missing only for a while, so a late upload from another instance is found', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { objects, client } = fakeBucket();
    const root = instanceRoot();
    const mirror = createLibraryMirror({ root, bucket: 'test', client, diskSpace: noDisk });
    const late = path.join(root, 'Library', 'late.png');
    expect(await mirror.hydrate(late)).toBe(false);
    expect(mirror.knownToExist(late)).toBe(false);
    // The other instance uploads it; a minute later it is asked for again and found.
    objects.set('Library/late.png', { body: new TextEncoder().encode('late'), etag: '"l"' });
    vi.setSystemTime(Date.now() + 60_000);
    expect(mirror.knownToExist(late)).toBe(true);
    expect(await mirror.hydrate(late)).toBe(true);
  });

  it('uploads an edited image before dropping its local copy', async () => {
    const { client } = fakeBucket();
    const root = instanceRoot();
    const mirror = createLibraryMirror({
      root,
      bucket: 'test',
      client,
      localBudgetBytes: 0,
      diskSpace: noDisk,
    });
    const image = path.join(root, 'Library', 'draft.png');

    write(root, 'Library/draft.png', 'first');
    await mirror.sync();
    expect(existsSync(image)).toBe(false);

    await mirror.hydrate(image);
    write(root, 'Library/draft.png', 'second-edit');
    // Uploaded by this sync, so only then is it safe to drop.
    expect((await mirror.sync()).uploaded).toBe(1);
    expect(existsSync(image)).toBe(false);
    expect(await mirror.hydrate(image)).toBe(true);
    expect(readFileSync(image, 'utf8')).toBe('second-edit');
  });
});
