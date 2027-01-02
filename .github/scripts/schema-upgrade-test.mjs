// The upgrade of a database that an earlier release made and uses.
//
// The release's own steps make a second database, and a server provisions a
// workspace in it. That is what the release before these tables left behind:
// the same steps, all of them done, and none of this distribution's tables.
// Called by boot-test.mjs.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const SERVER_DIR = resolve('packages/twenty-server');
const { Client } = createRequire(resolve(SERVER_DIR, 'package.json'))('pg');

const DATABASE = 'earlier_release';
const PORT = 3011;
const TABLES = [
  'avoraErasedOpportunity',
  'avoraOpportunityCommercialChange',
  'avoraOpportunityCommercialState',
  'avoraSalesAssignment',
  'avoraSalesDecision',
  'avoraSalesDecisionOutcome',
  'avoraSalesExperiment',
];

const databaseUrl = new URL(process.env.PG_DATABASE_URL);
databaseUrl.pathname = `/${DATABASE}`;
const redisUrl = new URL(process.env.REDIS_URL);
redisUrl.pathname = '/1';

const environment = {
  ...process.env,
  NODE_ENV: 'production',
  NODE_PORT: String(PORT),
  SERVER_URL: `http://localhost:${PORT}`,
  PG_DATABASE_URL: databaseUrl.toString(),
  REDIS_URL: redisUrl.toString(),
};

const start = (args) => {
  let log = '';
  const child = spawn('node', args, { cwd: SERVER_DIR, env: environment });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      log = (log + chunk).slice(-4000);
    });
  }
  const ended = new Promise((done) => child.on('close', done));
  return { child, ended, log: () => log };
};

const run = async (...args) => {
  const { ended, log } = start(args);
  const code = await ended;
  if (code !== 0) {
    throw new Error(`${args.join(' ')} ended with ${code}: ${log()}`);
  }
};

const provision = async (tenantId, token) => {
  const server = start(['dist/main']);
  try {
    for (let attempt = 0; ; attempt += 1) {
      const isUp = await fetch(`http://localhost:${PORT}/healthz`).then(({ ok }) => ok, () => false);
      if (isUp) break;
      if (attempt === 60) throw new Error(`the server did not start: ${server.log()}`);
      await new Promise((done) => setTimeout(done, 2000));
    }
    const response = await fetch(`http://localhost:${PORT}/internal/avora/v1/tenants/${tenantId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'earlier-release:step-1' },
    });
    return response.status;
  } finally {
    server.child.kill();
    await server.ended;
  }
};

export const testSchemaUpgrade = async ({ check, tenantId, provisioningToken }) => {
  const admin = new Client({ connectionString: process.env.PG_DATABASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  await admin.end();

  await run('dist/database/scripts/setup-db.js');
  await run('dist/command/command', 'run-instance-commands', '--force', '--include-slow');

  const status = await provision(tenantId, provisioningToken);
  check('the earlier release provisions a workspace', status === 200 || status === 201, status);

  const db = new Client({ connectionString: databaseUrl.toString() });
  await db.connect();
  const tables = async () =>
    (
      await db.query(
        `SELECT "table_name" AS name FROM information_schema.tables
          WHERE "table_schema" = 'core' AND "table_name" = ANY($1) ORDER BY 1`,
        [TABLES],
      )
    ).rows.map(({ name }) => name);
  // What decides where an upgrade resumes, for this image and the one before.
  const cursors = async () =>
    JSON.stringify(
      (
        await db.query(
          `SELECT * FROM "core"."upgradeMigration"
            WHERE "workspaceId" IS NOT NULL OR NOT "isInitial" ORDER BY "createdAt", "id"`,
        )
      ).rows,
    );

  try {
    const before = await cursors();
    check('the earlier release has none of the tables', (await tables()).length === 0);

    await run('dist/command/command', 'upgrade', '--dry-run');
    check('a dry run makes no table', (await tables()).length === 0);

    await run('dist/command/command', 'upgrade');
    const made = await tables();
    check('an upgrade of its database makes every table', made.length === TABLES.length, made);
    check('the upgrade moves no cursor, so the earlier image still runs', (await cursors()) === before);

    await run('dist/command/command', 'upgrade');
    check('a second upgrade changes nothing', (await cursors()) === before);
  } finally {
    await db.end();
  }
};
