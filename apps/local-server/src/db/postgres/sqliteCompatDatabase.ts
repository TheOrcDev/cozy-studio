import type { Database } from 'bun:sqlite';

import type { SyncPostgresClient } from './syncPostgresBridge';

// A Postgres-backed stand-in for the subset of the bun:sqlite Database API that the stores use:
// query(sql).all/get/run, run(sql), transaction(fn) with .immediate(), changes and
// lastInsertRowid. SQL keeps SQLite's `?` placeholders; the few statements whose meaning
// differs branch on isPostgresDatabase() at the call site instead of being rewritten here.

const POSTGRES_DIALECT = Symbol.for('cozy-studio.postgres-dialect');

// Tables whose integer key SQLite returns through lastInsertRowid.
const GENERATED_KEY_COLUMNS: Record<string, string> = {
  job_events: 'id',
  system_logs: 'id',
  output_generations: 'generation_number',
  chatgpt_credit_charges: 'id',
  catalog_file_moves: 'id',
  catalog_title_changes: 'id',
};

function sqliteGlobLiteralToPostgresRegex(literal: string) {
  const pattern = literal.slice(1, -1).replaceAll("''", "'");
  let regex = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === '*') regex += '.*';
    else if (char === '?') regex += '.';
    else if (char === '[') {
      const end = pattern.indexOf(']', index);
      if (end < 0) regex += '\\[';
      else {
        regex += pattern.slice(index, end + 1);
        index = end;
      }
    } else regex += /[\\.^$+(){}|]/.test(char) ? `\\${char}` : char;
  }
  return `'${`${regex}$`.replaceAll("'", "''")}'`;
}

function rewriteInsertOrReplace(sql: string) {
  const rewritten = sql.replace(/^(\s*)INSERT\s+OR\s+REPLACE\s+INTO\b/i, '$1INSERT INTO');
  const listed = /^\s*INSERT INTO\s+"?(\w+)"?\s*\(([^)]+)\)/i.exec(rewritten);
  if (!listed) return `${rewritten.trimEnd()} ON CONFLICT DO UPDATE SET`;
  const columns = listed[2].split(',').map((column) => column.trim().replaceAll('"', ''));
  const [key, ...rest] = columns;
  if (!key) return `${rewritten.trimEnd()} ON CONFLICT DO UPDATE SET`;
  const updates =
    rest.length > 0
      ? rest.map((column) => `${column} = EXCLUDED.${column}`).join(', ')
      : `${key} = EXCLUDED.${key}`;
  const conflict = `ON CONFLICT (${key}) DO UPDATE SET ${updates}`;
  return /\bRETURNING\b/i.test(rewritten)
    ? rewritten.replace(/\bRETURNING\b/i, `${conflict} RETURNING`)
    : `${rewritten.trimEnd()} ${conflict}`;
}

const translationCache = new Map<string, string | null>();

/** Rewrites SQLite-flavoured SQL that means the same thing in Postgres. Null means "skip". */
export function translateSqliteSql(sql: string): string | null {
  const cached = translationCache.get(sql);
  if (cached !== undefined) return cached;

  let translated: string | null;
  if (/^\s*PRAGMA\b/i.test(sql)) {
    translated = null;
  } else if (/^\s*(CREATE|ALTER|DROP|COMMENT)\b/i.test(sql)) {
    // Schema DDL is already Postgres. Rewriting `?`, LIKE, or camelCase would break
    // dollar-quoted function bodies and CREATE AGGREGATE.
    translated = sql;
  } else {
    let out = '';
    let unquoted = '';
    let placeholder = 0;
    let quote: "'" | '"' | null = null;
    // Unquoted identifiers fold to lower case in Postgres. Quote camelCase ones, the aliases the
    // stores read back, everywhere outside literals so `AS presetId` and a later `presetId` agree.
    const flush = () => {
      out += unquoted.replace(/(?<![\w$])([a-z]+[A-Z][A-Za-z0-9]*)\b/g, '"$1"');
      unquoted = '';
    };
    // A token is one character, or a whole `?NNN` numbered placeholder.
    for (const [char] of sql.matchAll(/\?\d+|[^]/gu)) {
      if (quote) {
        out += char;
        if (char === quote) quote = null;
        continue;
      }
      if (char === "'" || char === '"') {
        flush();
        quote = char;
        out += char;
        continue;
      }
      if (char.startsWith('?')) {
        // Like SQLite, a bare `?` takes the number after the highest one so far.
        const number = Number(char.slice(1)) || placeholder + 1;
        placeholder = Math.max(placeholder, number);
        unquoted += `$${number}`;
      } else unquoted += char;
    }
    flush();
    if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(out)) {
      out = out.replace(/^(\s*)INSERT\s+OR\s+IGNORE\s+INTO\b/i, '$1INSERT INTO');
      out = /\bRETURNING\b/i.test(out)
        ? out.replace(/\bRETURNING\b/i, 'ON CONFLICT DO NOTHING RETURNING')
        : `${out.trimEnd()} ON CONFLICT DO NOTHING`;
    } else if (/^\s*INSERT\s+OR\s+REPLACE\s+INTO\b/i.test(out)) {
      out = rewriteInsertOrReplace(out);
    }
    // SQLite planner hints and ASCII-case LIKE have no Postgres equivalent.
    out = out.replace(/\s+INDEXED BY \w+/gi, '');
    out = out.replace(/\bLIKE\b/gi, 'ILIKE');
    // SQLite accepts CROSS JOIN ... ON (inner join). Postgres CROSS JOIN cannot take ON.
    out = out.replace(/\bCROSS JOIN\b/gi, 'INNER JOIN');
    // Unary `+column` is a SQLite planner hint; Postgres has no unary plus on text.
    out = out.replace(/(?<=^|[\s(,])\+(?=[A-Za-z_])/g, '');
    // SQLite SUM(a = b) is 0/1; Postgres SUM of boolean is not defined.
    out = out.replace(
      /\bSUM\s*\(\s*([A-Za-z_][\w.]*)\s*=\s*([A-Za-z_][\w.]*)\s*\)/gi,
      'SUM((($1) = ($2))::int)',
    );
    out = out.replace(/\bNOT GLOB\s+('(?:''|[^'])*')/gi, (_, literal: string) => {
      return `!~ ${sqliteGlobLiteralToPostgresRegex(literal)}`;
    });
    out = out.replace(/\bGLOB\s+('(?:''|[^'])*')/gi, (_, literal: string) => {
      return `~ ${sqliteGlobLiteralToPostgresRegex(literal)}`;
    });
    translated = out;
  }
  translationCache.set(sql, translated);
  return translated;
}

function normalizeParams(params: readonly unknown[]) {
  // bun:sqlite accepts either spread values or a single array.
  const values = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
  return values.map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'bigint') return value.toString();
    return value;
  });
}

function generatedKeyColumn(sql: string) {
  const match = /^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+"?(\w+)"?/i.exec(sql);
  if (!match || /\bRETURNING\b/i.test(sql)) return null;
  return GENERATED_KEY_COLUMNS[match[1].toLowerCase()] ?? null;
}

export interface PostgresCompatDatabase {
  readonly [POSTGRES_DIALECT]: true;
  readonly client: SyncPostgresClient;
}

export function isPostgresDatabase(db: unknown): db is PostgresCompatDatabase {
  return Boolean(db && typeof db === 'object' && POSTGRES_DIALECT in db);
}

/** Creates the Postgres stand-in typed as the bun:sqlite Database the stores expect. */
export function createSqliteCompatPostgresDatabase(client: SyncPostgresClient): Database {
  let transactionDepth = 0;

  const execute = (sql: string, params: readonly unknown[]) => {
    const translated = translateSqliteSql(sql);
    if (translated === null) return { rows: [] as Record<string, unknown>[], rowCount: 0 };
    return client.query(translated, normalizeParams(params));
  };

  const runStatement = (sql: string, params: readonly unknown[]) => {
    const keyColumn = generatedKeyColumn(sql);
    const result = execute(keyColumn ? `${sql.trimEnd()} RETURNING ${keyColumn}` : sql, params);
    const lastInsertRowid = keyColumn ? Number(result.rows[0]?.[keyColumn] ?? 0) : 0;
    return { changes: result.rowCount, lastInsertRowid };
  };

  const statement = (sql: string) => ({
    all: (...params: unknown[]) => execute(sql, params).rows,
    get: (...params: unknown[]) => execute(sql, params).rows[0] ?? null,
    run: (...params: unknown[]) => runStatement(sql, params),
    values: (...params: unknown[]) => execute(sql, params).rows.map((row) => Object.values(row)),
    finalize: () => undefined,
  });

  const transaction = <Args extends unknown[], Result>(work: (...args: Args) => Result) => {
    const run = (...args: Args): Result => {
      const savepoint = transactionDepth > 0 ? `cozy_sp_${transactionDepth}` : null;
      client.query(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN');
      transactionDepth += 1;
      try {
        const result = work(...args);
        transactionDepth -= 1;
        client.query(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        transactionDepth -= 1;
        client.query(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}` : 'ROLLBACK');
        throw error;
      }
    };
    // Postgres row locks and unique constraints replace SQLite's write-lock modes.
    return Object.assign(run, { immediate: run, deferred: run, exclusive: run });
  };

  const database = {
    [POSTGRES_DIALECT]: true as const,
    client,
    query: statement,
    prepare: statement,
    run: (sql: string, ...params: unknown[]) => runStatement(sql, params),
    exec: (sql: string, ...params: unknown[]) => runStatement(sql, params),
    transaction,
    close: () => client.close(),
    get inTransaction() {
      return transactionDepth > 0;
    },
  };
  return database as unknown as Database;
}
