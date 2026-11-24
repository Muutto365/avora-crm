// Seeds a row-level permission predicate into a workspace created by
// boot-test.mjs and checks that the workspace is then refused: this
// distribution cannot evaluate predicates, so it must not serve data
// without them.
//
// Computed permissions are cached in the shared cache and in the running
// server's memory, so the check runs after a flush and a restart:
//   node row-level-refusal-test.mjs seed    (needs PG_DATABASE_URL)
//   (flush the cache, restart the server)
//   node row-level-refusal-test.mjs check
// Both read BOOT_STATE_FILE, written by boot-test.mjs.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const SERVER_DIR = resolve('packages/twenty-server');
const { Client } = createRequire(resolve(SERVER_DIR, 'package.json'))('pg');

const { apiToken, workspaceId, adminRoleId } = JSON.parse(
  readFileSync(process.env.BOOT_STATE_FILE, 'utf8'),
);

let failures = 0;

const check = (label, condition, detail) => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}${condition ? '' : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
  if (!condition) failures += 1;
};

const request = async (path, body) => {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, text: await response.text() };
};

const seed = async () => {
  const before = await request('/rest/companies?limit=1');
  check('records are served before any predicate exists', before.status === 200, before);

  const client = new Client({ connectionString: process.env.PG_DATABASE_URL });
  await client.connect();

  try {
    const {
      rows: [target],
    } = await client.query(
      `SELECT o.id AS "objectMetadataId", f.id AS "fieldMetadataId", r."applicationId"
         FROM core."objectMetadata" o
         JOIN core."fieldMetadata" f ON f."objectMetadataId" = o.id AND f.name = 'name'
         JOIN core."role" r ON r.id = $2
        WHERE o."workspaceId" = $1 AND o."nameSingular" = 'company'`,
      [workspaceId, adminRoleId],
    );
    const {
      rows: [operand],
    } = await client.query(
      `SELECT e.enumlabel AS label FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'rowLevelPermissionPredicate_operand_enum'
        ORDER BY e.enumsortorder LIMIT 1`,
    );

    await client.query(
      `INSERT INTO core."rowLevelPermissionPredicate"
         ("id", "universalIdentifier", "applicationId", "workspaceId", "roleId",
          "objectMetadataId", "fieldMetadataId", "operand", "value")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        randomUUID(),
        randomUUID(),
        target.applicationId,
        workspaceId,
        adminRoleId,
        target.objectMetadataId,
        target.fieldMetadataId,
        operand.label,
        JSON.stringify('seeded'),
      ],
    );
    check('a predicate row was seeded', true);
  } finally {
    await client.end();
  }

};

const checkRefusal = async () => {
  const rest = await request('/rest/companies?limit=1');
  check(
    'REST refuses the workspace once a predicate exists',
    rest.status >= 400 &&
      rest.text.includes('RowLevelPermission') &&
      !rest.text.includes('"companies"'),
    rest,
  );

  const graphql = await request('/graphql', {
    query: '{ companies(first: 1) { edges { node { id } } } }',
  });
  check(
    'GraphQL refuses the workspace once a predicate exists',
    graphql.text.includes('RowLevelPermission') &&
      !graphql.text.includes('"edges"'),
    graphql,
  );
};

const main = () =>
  process.argv[2] === 'seed' ? seed() : checkRefusal();

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(() => {
    console.log(failures === 0 ? '\nRow-level refusal checks passed.' : `\n${failures} check(s) failed.`);
    process.exitCode = failures === 0 ? 0 : 1;
  });
