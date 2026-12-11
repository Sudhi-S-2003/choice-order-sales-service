/**
 * In-process check of prisma/sql/contract-views.sql: every contract view is granted to the reader role, and nothing else is (the
 * paging audit, 24 Nov 2026: a view added without its grant passed every suite, as they run as the owner). The same file in every
 * service that has it. The database as the role itself: test/lists-db-exercise.ts (scripts/lists-db-exercise.sh).
 *   npx ts-node test/reader-views-exercise.ts   (npm run test:reader-views)
 */
import * as assert from 'assert';
import { contractViews, contractViewsSql, readerFindings } from './reader-views';

const results: [string, boolean, string?][] = [];
function check(name: string, fn: () => void) {
  try {
    fn();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.message]);
  }
}

check('Every contract view is granted to the reader role, after the revoke, and nothing else is', () => {
  const sql = contractViewsSql();
  const { role, views } = contractViews(sql);
  assert.match(role, /^choice_\w+_reader$/);
  assert.ok(views.length > 0);
  assert.deepStrictEqual(readerFindings(sql), []);
});

check('A forgotten, misplaced or wider grant is found', () => {
  const file = (over: { views?: string; before?: string; grants?: string }) => `
    ${over.views ?? 'CREATE OR REPLACE VIEW v_a AS SELECT 1 AS x; -- CREATE VIEW v_note\nCREATE VIEW v_b AS SELECT 2 AS x;'}
    CREATE ROLE choice_x_reader LOGIN PASSWORD NULL;
    ${over.before ?? ''}
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_x_reader;
    ${over.grants ?? 'GRANT SELECT ON v_a,\n v_b TO choice_x_reader;'}`;
  assert.deepStrictEqual(readerFindings(file({})), []);
  assert.deepStrictEqual(readerFindings(file({ grants: 'GRANT SELECT ON v_a TO choice_x_reader; -- GRANT SELECT ON v_b TO choice_x_reader;' })), ['v_b is not granted to choice_x_reader']);
  assert.deepStrictEqual(readerFindings(file({ grants: 'GRANT SELECT ON v_a, v_b, orders TO choice_x_reader;' })), ['orders is granted and is no view of this file']);
  assert.deepStrictEqual(readerFindings(file({ before: 'GRANT SELECT ON v_b TO choice_x_reader;', grants: 'GRANT SELECT ON v_a TO choice_x_reader;' })), ['v_b is granted before everything is revoked']);
  assert.deepStrictEqual(readerFindings(file({ grants: 'GRANT SELECT ON v_a, v_b TO choice_x_reader; GRANT ALL ON v_a TO choice_x_reader;' })), ['more than reading is granted: GRANT ALL ON v_a TO choice_x_reader']);
  assert.deepStrictEqual(readerFindings(file({ grants: 'GRANT SELECT ON v_a, v_b TO choice_x_reader; GRANT SELECT ON v_a TO PUBLIC;' })), ['v_a granted to PUBLIC']);
  assert.deepStrictEqual(readerFindings(`CREATE ROLE choice_x_reader LOGIN; REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_x_reader; GRANT SELECT ON v_a TO choice_x_reader; CREATE VIEW v_a AS SELECT 1;`), ['v_a is granted before it is made']);
  assert.strictEqual(readerFindings('CREATE VIEW v_a AS SELECT 1;').length, 1);
  // A GRANT spelt out in a message for the superuser (a HINT) is text, not a grant of this file; the same words outside a
  // literal still are, and a "--" or an apostrophe inside a literal does not hide what follows it
  const hint = `DO $$ BEGIN RAISE EXCEPTION 'no admin' USING HINT = format('Run: GRANT choice_x_reader TO %I WITH ADMIN OPTION; -- then sync', current_user); END $$;`;
  assert.deepStrictEqual(readerFindings(file({ before: hint })), []);
  assert.deepStrictEqual(readerFindings(file({ before: `SELECT 'it''s -- fine'; GRANT choice_x_reader TO someone WITH ADMIN OPTION;` })), ['more than reading is granted: GRANT choice_x_reader TO someone WITH ADMIN OPTION']);
});

for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
const passed = results.filter(([, ok]) => ok).length;
console.log(`\n${passed} of ${results.length} checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
