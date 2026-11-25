/**
 * db:reader-password (scripts/set-reader-password.js) with no database: pg is replaced by a stand-in. Before any ALTER ROLE the
 * script signs in as the reader role with the password, on the owner URL's host and database; when that works it changes nothing.
 * The password is never printed, and a failed sign-in prints only its error code.
 *
 *   npx ts-node test/reader-password-exercise.ts   (npm run test:reader-password)
 */
import * as assert from 'assert';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, run: () => unknown | Promise<unknown>) {
  try {
    await run();
    results.push({ name, ok: true });
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
}

async function main() {
  await check('db:reader-password: a reader that already signs in with the password is left alone, so a revoked ADMIN option no longer blocks the migrate job', () => {
    // pg is replaced by a stand-in: the reader signs in only with STUB_READER_PASSWORD; ALTER ROLE is refused when STUB_DENY is set
    const dir = mkdtempSync(join(tmpdir(), 'reader-password-'));
    const stub = join(dir, 'pg-stub.js');
    writeFileSync(
      stub,
      `const Module = require('module');
const { EventEmitter } = require('events');
const load = Module._load;
class Client {
  constructor(options) { this.url = new URL(options.connectionString); this.connection = new EventEmitter(); }
  on() { return this; }
  async connect() {
    const user = decodeURIComponent(this.url.username);
    const reader = user === process.env.STUB_ROLE;
    if (reader && process.env.STUB_ASKS !== '0') this.connection.emit('authenticationSASL', {});
    if (reader && decodeURIComponent(this.url.password) !== process.env.STUB_READER_PASSWORD) {
      throw Object.assign(new Error('password authentication failed'), { code: '28P01' });
    }
    console.log('[stub] signed in as ' + (reader ? 'the reader' : 'the owner') + ' on ' + this.url.host + this.url.pathname);
  }
  async query(sql) {
    if (sql.startsWith('ALTER ROLE')) {
      console.log('[stub] ALTER ROLE');
      if (process.env.STUB_DENY) throw Object.assign(new Error('permission denied to alter role'), { code: '42501' });
    }
    return { rows: [] };
  }
  async end() {}
  escapeIdentifier(value) { return '"' + value + '"'; }
  escapeLiteral(value) { return "'" + value.replace(/'/g, "''") + "'"; }
}
Module._load = function (request, ...rest) {
  return request === 'pg' ? { Client } : load.call(this, request, ...rest);
};
`,
    );
    const role = 'choice_order_reader';
    const sample = 'change-me-order-reader';
    const strong = "Str0ng@pass:/#%?'word";
    const run = (args: string[], env: Record<string, string>) => {
      const result = spawnSync(process.execPath, ['-r', stub, 'scripts/set-reader-password.js', ...args], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', NODE_ENV: 'development', ORDERS_DATABASE_URL: 'postgresql://owner:ownerpw@localhost:5432/compliance', STUB_ROLE: role, ...env },
      });
      const out = `${result.stdout}${result.stderr}`;
      for (const secret of [sample, strong, 'ownerpw']) assert.ok(!out.includes(secret), 'a password was printed');
      return { status: result.status, out };
    };
    try {
      // --local, already set: one sign-in as the reader on the owner's host and database, no ALTER ROLE
      let r = run(['--local'], { STUB_READER_PASSWORD: sample });
      assert.strictEqual(r.status, 0, r.out);
      assert.ok(r.out.includes(`${role} already signs in with this password: nothing to change.`), r.out);
      assert.ok(r.out.includes('[stub] signed in as the reader on localhost:5432/compliance'), r.out);
      assert.ok(!r.out.includes('ALTER ROLE') && !r.out.includes('as the owner'), r.out);
      // --local, not set yet: the failed sign-in prints only its code, then the owner sets it
      r = run(['--local'], { STUB_READER_PASSWORD: '' });
      assert.strictEqual(r.status, 0, r.out);
      assert.ok(r.out.includes(`Could not confirm that ${role} signs in with this password (28P01): setting it.`) && r.out.includes('[stub] ALTER ROLE') && r.out.includes(`Password set for ${role}.`), r.out);
      // A server that trusts the address lets the reader in without asking for a password: that proves nothing, so it is set
      r = run(['--local'], { STUB_READER_PASSWORD: sample, STUB_ASKS: '0' });
      assert.strictEqual(r.status, 0, r.out);
      assert.ok(r.out.includes(`Could not confirm that ${role} signs in with this password (NO_PASSWORD_ASKED)`) && r.out.includes(`Password set for ${role}.`) && !r.out.includes('already signs in'), r.out);
      // No host in the owner URL (a socket in the query): never tried as someone else, the password is set
      r = run([], { READER_ROLE_PASSWORD: strong, STUB_READER_PASSWORD: strong, ORDERS_DATABASE_URL: 'postgresql:///compliance?host=/var/run/postgresql' });
      assert.strictEqual(r.status, 0, r.out);
      assert.ok(r.out.includes('(NO_HOST): setting it.') && r.out.includes(`Password set for ${role}.`) && !r.out.includes('as the reader'), r.out);
      // The CloudNativePG case: the owner may not alter the role, but the password is already right, so it exits 0
      r = run([], { READER_ROLE_PASSWORD: strong, STUB_READER_PASSWORD: strong, STUB_DENY: '1' });
      assert.strictEqual(r.status, 0, r.out);
      assert.ok(r.out.includes('nothing to change') && !r.out.includes('ALTER ROLE'), r.out);
      // A real change still needs ALTER ROLE, and its refusal still fails the job with the code alone
      r = run([], { READER_ROLE_PASSWORD: strong, STUB_READER_PASSWORD: 'another-password-123', STUB_DENY: '1' });
      assert.strictEqual(r.status, 1, r.out);
      assert.ok(r.out.includes(`Could not set the password for ${role}: 42501`), r.out);
      // --local stays refused away from this machine, and a weak password is refused before any sign-in
      r = run(['--local'], { ORDERS_DATABASE_URL: 'postgresql://owner:ownerpw@db.example.internal:5432/compliance' });
      assert.strictEqual(r.status, 1, r.out);
      assert.ok(r.out.includes('Refusing --local on db.example.internal') && !r.out.includes('[stub]'), r.out);
      r = run([], { READER_ROLE_PASSWORD: 'short' });
      assert.ok(r.status === 1 && r.out.includes('READER_ROLE_PASSWORD must be set') && !r.out.includes('[stub]'), r.out);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `\n      ${r.error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main();
