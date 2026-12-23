import { describe, expect, it } from 'vitest';

import { translateSqliteSql } from './sqliteCompatDatabase';

describe('translateSqliteSql', () => {
  it('numbers placeholders outside string literals', () => {
    expect(translateSqliteSql("SELECT * FROM t WHERE a = ? AND b = '?' AND c = ?")).toBe(
      "SELECT * FROM t WHERE a = $1 AND b = '?' AND c = $2",
    );
    // SQLite's `?NNN` names a parameter, and a later bare `?` continues after the highest one.
    expect(translateSqliteSql('SELECT ?, ?, CASE WHEN ?3 = ?1 THEN ?3 END, ?')).toBe(
      'SELECT $1, $2, CASE WHEN $3 = $1 THEN $3 END, $4',
    );
  });

  it('keeps camelCase aliases and skips PRAGMA statements', () => {
    expect(translateSqliteSql('SELECT last_used_at AS lastUsedAt FROM t')).toBe(
      'SELECT last_used_at AS "lastUsedAt" FROM t',
    );
    expect(translateSqliteSql('PRAGMA foreign_keys = ON')).toBeNull();
  });

  it('quotes camelCase identifiers where they are read back, but not inside literals', () => {
    expect(
      translateSqliteSql(
        "SELECT x AS presetId FROM t WHERE presetId <> '' AND s.presetId = 'a presetId' GROUP BY presetId",
      ),
    ).toBe(
      `SELECT x AS "presetId" FROM t WHERE "presetId" <> '' AND s."presetId" = 'a presetId' GROUP BY "presetId"`,
    );
  });

  it('turns INSERT OR IGNORE into ON CONFLICT DO NOTHING', () => {
    expect(translateSqliteSql('INSERT OR IGNORE INTO t (a) SELECT ?')).toBe(
      'INSERT INTO t (a) SELECT $1 ON CONFLICT DO NOTHING',
    );
  });

  it('turns INSERT OR REPLACE into ON CONFLICT DO UPDATE', () => {
    expect(translateSqliteSql('INSERT OR REPLACE INTO t (id, name) VALUES (?, ?)')).toBe(
      'INSERT INTO t (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name',
    );
  });

  it('strips INDEXED BY planner hints and uses ILIKE', () => {
    expect(translateSqliteSql('SELECT * FROM t INDEXED BY idx_t WHERE name LIKE ?')).toBe(
      'SELECT * FROM t WHERE name ILIKE $1',
    );
  });

  it('turns CROSS JOIN ... ON into INNER JOIN and drops unary plus planner hints', () => {
    expect(
      translateSqliteSql(
        "SELECT COUNT(*) FROM a CROSS JOIN b ON b.id = a.id WHERE +status IN ('done')",
      ),
    ).toBe("SELECT COUNT(*) FROM a INNER JOIN b ON b.id = a.id WHERE status IN ('done')");
  });

  it('casts SQLite boolean SUM comparisons to int without rewriting CASE sums', () => {
    expect(
      translateSqliteSql(
        'SELECT SUM(image.folder_id = member.collection_id) AS folder_count FROM t',
      ),
    ).toBe('SELECT SUM(((image.folder_id) = (member.collection_id))::int) AS folder_count FROM t');
    expect(
      translateSqliteSql("SELECT SUM(CASE WHEN dhash = '' THEN 1 ELSE 0 END) AS skipped FROM t"),
    ).toBe("SELECT SUM(CASE WHEN dhash = '' THEN 1 ELSE 0 END) AS skipped FROM t");
  });

  it('turns SQLite GLOB patterns into POSIX regex', () => {
    expect(
      translateSqliteSql(
        "SELECT 1 FROM t WHERE value GLOB 'source-????????*' AND rest NOT GLOB '*[^0-9a-f]*'",
      ),
    ).toBe("SELECT 1 FROM t WHERE value ~ '^source-.........*$' AND rest !~ '^.*[^0-9a-f].*$'");
  });

  it('leaves CREATE FUNCTION bodies unchanged', () => {
    const ddl = `CREATE OR REPLACE FUNCTION json_valid(doc text) RETURNS boolean
    LANGUAGE sql STABLE STRICT AS $$ SELECT pg_input_is_valid(doc, 'jsonb') $$`;
    expect(translateSqliteSql(ddl)).toBe(ddl);
  });
});
