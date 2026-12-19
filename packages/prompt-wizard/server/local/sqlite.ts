import { createRequire } from 'node:module';
import type { Database } from 'bun:sqlite';

const require = createRequire(import.meta.url);

export type { Database };

/**
 * Opens a SQLite file. `bun:sqlite` is required at run time so Node/esbuild hosted bundles skip
 * it (same pattern as `apps/local-server/src/db/connection.ts`). Vitest on Node falls back to
 * `node:sqlite`.
 */
export function openSqliteDatabase(
  filePath: string,
  options: { readonly?: boolean } = {},
): Database {
  try {
    const { Database: Sqlite } = require('bun:sqlite') as typeof import('bun:sqlite');
    return options.readonly ? new Sqlite(filePath, { readonly: true }) : new Sqlite(filePath);
  } catch {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    return new DatabaseSync(filePath, {
      readOnly: options.readonly === true,
    }) as unknown as Database;
  }
}
