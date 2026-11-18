/**
 * scripts/set-reader-password.js with no database: pg is replaced by test/fake-pg.js. Before any ALTER ROLE the script signs
 * in as the reader role with the password, on the owner URL's host, port and database; when that works it changes nothing.
 * The password is never printed, and a failed sign-in prints only its error code.
 *
 *   npx ts-node test/reader-password-exercise.ts
 */
import * as assert from 'assert';
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err.message]);
  }
}

const root = join(__dirname, '..');
const role = /CREATE ROLE (choice_[a-z]+_reader)/.exec(readFileSync(join(root, 'prisma', 'sql', 'contract-views.sql'), 'utf8'))![1];
// Every character a URL treats specially, and a quote for the SQL literal. A test value, never a real one
const PASSWORD = "Rdr%41 p@ss:w/rd#?&='x-2026";
const OWNER_URL = 'postgresql://app_owner:owner-test-value@db.internal:6432/choice_orders_db?sslmode=disable';

interface FakeClient {
  user: string;
  password: string;
  host: string;
  port: string;
  database: string;
  search: string;
  connectionTimeoutMillis: number | null;
  connected: boolean;
  queries: string[];
}

let runs = 0;
function run(args: string[], env: Record<string, string>) {
  const log = join(tmpdir(), `fake-pg-${process.pid}-${++runs}.json`);
  const res = spawnSync(process.execPath, ['-r', join(__dirname, 'fake-pg.js'), join(root, 'scripts', 'set-reader-password.js'), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', FAKE_PG_OWNER_USER: 'app_owner', FAKE_PG_LOG: log, ...env },
  });
  const clients: FakeClient[] = existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : [];
  rmSync(log, { force: true });
  return { status: res.status, out: `${res.stdout}${res.stderr}`, clients };
}

const deployment = (extra: Record<string, string> = {}) => ({ ORDERS_DATABASE_URL: OWNER_URL, READER_ROLE_PASSWORD: PASSWORD, ...extra });
const neverPrinted = (out: string) => {
  assert.ok(!out.includes(PASSWORD), 'the password is printed');
  assert.ok(!out.includes('owner-test-value'), "the owner's password is printed");
  assert.ok(!out.includes('password authentication failed'), 'an error message is printed, not only its code');
};

async function main() {
  await check(`The reader role already signs in with this password: "nothing to change", exit 0, no ALTER ROLE`, () => {
    const { status, out, clients } = run([], deployment({ FAKE_PG_PROBE: 'ok' }));
    assert.strictEqual(status, 0, out);
    assert.match(out, new RegExp(`^${role} already signs in with this password: nothing to change\\.$`, 'm'));
    assert.strictEqual(clients.length, 1, 'only the probe connects; the owner never does');
    const [probe] = clients;
    assert.deepStrictEqual(
      { user: probe.user, host: probe.host, port: probe.port, database: probe.database, search: probe.search },
      { user: role, host: 'db.internal', port: '6432', database: 'choice_orders_db', search: '?sslmode=disable' },
      "the probe is the owner URL with the reader role: same host, port, database and options",
    );
    assert.strictEqual(probe.password, PASSWORD, 'the password reaches pg as given, special characters and all');
    assert.deepStrictEqual(probe.queries, ['SELECT 1']);
    assert.strictEqual(probe.connectionTimeoutMillis, 10_000, 'a probe that cannot connect gives up');
    neverPrinted(out);
  });

  await check('The reader role does not sign in yet (28P01): only the code is printed, then the owner sets the password as before', () => {
    const { status, out, clients } = run([], deployment({ FAKE_PG_PROBE: '28P01' }));
    assert.strictEqual(status, 0, out);
    assert.match(out, new RegExp(`${role} does not sign in with this password \\(28P01\\): setting it\\.`));
    assert.match(out, new RegExp(`^Password set for ${role}\\.$`, 'm'));
    assert.strictEqual(clients.length, 2);
    const [probe, owner] = clients;
    assert.strictEqual(probe.connected, false);
    assert.deepStrictEqual(probe.queries, []);
    assert.strictEqual(owner.user, 'app_owner');
    assert.deepStrictEqual(owner.queries, [`ALTER ROLE "${role}" PASSWORD '${PASSWORD.replace(/'/g, "''")}'`]);
    neverPrinted(out);
  });

  await check('A probe that fails and an ALTER ROLE the owner may not run: exit 1 with the error code only', () => {
    const { status, out } = run([], deployment({ FAKE_PG_PROBE: '28P01', FAKE_PG_ALTER: '42501' }));
    assert.strictEqual(status, 1, out);
    assert.match(out, new RegExp(`Could not set the password for ${role}: 42501`));
    neverPrinted(out);
  });

  await check('--local still works: the sample password on localhost, probed first; refused on any other host', () => {
    const sample = role.replace('choice_', 'change-me-').replace('_reader', '-reader');
    const local = run(['--local'], { ORDERS_DATABASE_URL: 'postgresql://app_owner:owner-test-value@localhost:5432/choice_orders_db', FAKE_PG_PROBE: 'ok' });
    assert.strictEqual(local.status, 0, local.out);
    assert.strictEqual(local.clients[0].password, sample);
    assert.strictEqual(local.clients[0].host, 'localhost');
    assert.match(local.out, /nothing to change/);

    const unset = run(['--local'], { ORDERS_DATABASE_URL: 'postgresql://app_owner:owner-test-value@localhost:5432/choice_orders_db', FAKE_PG_PROBE: '28P01' });
    assert.strictEqual(unset.status, 0, unset.out);
    assert.match(unset.clients[1].queries[0], new RegExp(`^ALTER ROLE "${role}" PASSWORD '${sample}'$`));

    const remote = run(['--local'], { ORDERS_DATABASE_URL: OWNER_URL, FAKE_PG_PROBE: 'ok' });
    assert.strictEqual(remote.status, 1);
    assert.match(remote.out, /Refusing --local on db\.internal/);
    assert.strictEqual(remote.clients.length, 0, 'nothing connects');
  });

  await check('A missing or sample password is refused before anything connects', () => {
    for (const READER_ROLE_PASSWORD of ['', 'short', 'change-me-order-reader-1234']) {
      const { status, out, clients } = run([], { ORDERS_DATABASE_URL: OWNER_URL, READER_ROLE_PASSWORD, FAKE_PG_PROBE: 'ok' });
      assert.strictEqual(status, 1);
      assert.match(out, /READER_ROLE_PASSWORD must be set/);
      assert.strictEqual(clients.length, 0);
    }
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
