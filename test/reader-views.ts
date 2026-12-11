/**
 * The contract views and their reader role, from prisma/sql/contract-views.sql and from a database built with it. The same file in
 * every service that has it. Every suite runs as the owner, who may read everything: a view added without a grant passes them all,
 * and its first reader is refused in production. So the file is read for grants (readerFindings), and the database as the role
 * itself (assertReaderReads).
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

interface Db {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export const contractViewsSql = (): string => fs.readFileSync(path.join(__dirname, '..', 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');

/**
 * The statements, without comments or the text of string literals: where each starts matters. A literal is emptied, not
 * removed, so a HINT that spells out a GRANT for the superuser to run is not read as a grant of this file. One pass, so a
 * "--" inside a literal and an apostrophe inside a comment are each read for what they are.
 */
const statements = (sql: string) => sql.replace(/--[^\n]*|'(?:[^']|'')*'/g, (m) => (m.startsWith('--') ? '' : "''"));

export function contractViews(sql: string): { role: string; views: string[] } {
  const code = statements(sql);
  const role = /CREATE ROLE (\w+) LOGIN/.exec(code)?.[1] ?? '';
  return { role, views: [...new Set([...code.matchAll(/CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW (\w+)/g)].map((m) => m[1]))] };
}

/** What is wrong with the grants of a contract-views.sql: nothing when every view, and nothing else, is granted after the revoke. */
export function readerFindings(sql: string): string[] {
  const code = statements(sql);
  const { role, views } = contractViews(sql);
  if (!role) return ['no reader role is created'];
  const revoke = code.indexOf(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
  const grants = [...code.matchAll(/GRANT SELECT ON ([\s\S]*?) TO (\w+)\s*;/g)].map((m) => ({ at: m.index!, names: m[1].split(',').map((n) => n.trim()), to: m[2] }));
  const granted = new Set(grants.flatMap((g) => (g.to === role ? g.names : [])));
  return [
    ...(revoke < 0 ? ['nothing is revoked first, so a grant taken away here would stay in a database built before'] : []),
    ...views.filter((v) => !granted.has(v)).map((v) => `${v} is not granted to ${role}`),
    ...[...granted].filter((n) => !views.includes(n)).map((n) => `${n} is granted and is no view of this file`),
    ...grants.filter((g) => g.to !== role).map((g) => `${g.names.join(', ')} granted to ${g.to}`),
    // A grant above the revoke is undone by it; a view after its grant is refused when the file is applied to an empty database
    ...grants.filter((g) => g.at < revoke).map((g) => `${g.names.join(', ')} is granted before everything is revoked`),
    ...grants.flatMap((g) => g.names.filter((n) => code.search(new RegExp(`VIEW ${n}\\b`)) > g.at).map((n) => `${n} is granted before it is made`)),
    ...[...code.matchAll(/GRANT (?!SELECT|USAGE|CONNECT|EXECUTE)([^;]*);/g)].map((m) => `more than reading is granted: GRANT ${m[1].trim()}`),
  ];
}

/** As the reader role: every contract view of this database can be read, no base table can, and nothing can be written. */
export async function assertReaderReads(db: Db): Promise<{ views: number; tables: number }> {
  const { role, views } = contractViews(contractViewsSql());
  const inDatabase = (await db.query(`SELECT viewname FROM pg_views WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.viewname as string);
  assert.deepStrictEqual(inDatabase, [...views].sort(), 'the views of the database are those of contract-views.sql');
  const tables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.tablename as string);
  await db.query(`SET ROLE ${role}`);
  try {
    for (const view of views) {
      // Every column, so a function or a type of the view the role may not use is found too
      await db.query(`SELECT * FROM ${view} LIMIT 1`);
      await assert.rejects(db.query(`DELETE FROM ${view}`), /permission denied|cannot delete/, view);
    }
    for (const table of tables) await assert.rejects(db.query(`SELECT 1 FROM "${table}" LIMIT 1`), /permission denied/, table);
  } finally {
    await db.query('RESET ROLE');
  }
  return { views: views.length, tables: tables.length };
}
