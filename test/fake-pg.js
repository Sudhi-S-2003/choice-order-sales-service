// Preloaded by test/reader-password-exercise.ts (node -r): stands in for pg, so scripts/set-reader-password.js runs with no
// database. The connection string is read with pg's own parser, as pg reads it.
//   FAKE_PG_OWNER_USER  the owner URL's user; any other user is the reader role's sign-in probe
//   FAKE_PG_PROBE       how the probe ends: ok, or the error code it fails with (28P01)
//   FAKE_PG_ALTER       how ALTER ROLE ends: ok, or the error code it fails with (42501)
//   FAKE_PG_LOG         every client, its sign-in and its queries are written here as JSON when the process exits
const Module = require('module');
const fs = require('fs');
const { parse } = require('pg-connection-string');

const clients = [];

const failure = (code, password) =>
  // The message carries the password on purpose: the script must print the code only, never a message
  Object.assign(new Error(`password authentication failed (${password})`), { code });

class Client {
  constructor(config) {
    const c = parse(config.connectionString);
    this.entry = {
      user: c.user,
      password: c.password,
      host: c.host,
      port: c.port,
      database: c.database,
      search: new URL(config.connectionString).search,
      connectionTimeoutMillis: config.connectionTimeoutMillis ?? null,
      connected: false,
      queries: [],
    };
    clients.push(this.entry);
  }

  on() {
    return this;
  }

  async connect() {
    const outcome = this.entry.user === process.env.FAKE_PG_OWNER_USER ? 'ok' : process.env.FAKE_PG_PROBE || 'ok';
    if (outcome !== 'ok') throw failure(outcome, this.entry.password);
    this.entry.connected = true;
  }

  async query(sql) {
    this.entry.queries.push(sql);
    const alter = process.env.FAKE_PG_ALTER || 'ok';
    if (/^ALTER ROLE/.test(sql) && alter !== 'ok') throw failure(alter, this.entry.password);
    return { rows: [{ '?column?': 1 }] };
  }

  async end() {
    this.entry.ended = true;
  }

  escapeIdentifier(value) {
    return `"${value.replace(/"/g, '""')}"`;
  }

  escapeLiteral(value) {
    return `'${value.replace(/'/g, "''")}'`;
  }
}

const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'pg') return { Client };
  return load.call(this, request, parent, isMain);
};

process.on('exit', () => {
  if (process.env.FAKE_PG_LOG) fs.writeFileSync(process.env.FAKE_PG_LOG, JSON.stringify(clients));
});
