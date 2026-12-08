// End-to-end checks of the OIDC bearer path against a running server.
//
// The identity provider is the stand-in in test-issuer.mjs. Tenants A and B
// were provisioned by boot-test.mjs (BOOT_STATE_FILE); tenant C never was.
//
// Usage: BOOT_STATE_FILE=... TEST_ISSUER_KEYS_FILE=... PG_DATABASE_URL=... \
//   node oidc-bearer-test.mjs

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import {
  assertServerBinding,
  fixedKey,
  ISSUER_BASE,
  mint,
  now,
  ORG_ISSUER,
  orgKey,
  orgToken,
  personClaims,
  staffToken,
  startKeyServer,
  strangerKey,
  TENANT_A,
  TENANT_B,
  TENANT_STAFF,
} from './test-issuer.mjs';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const TENANT_C = 'a1b2c3d4-0000-4000-8000-00000000000c';

const SERVER_DIR = resolve('packages/twenty-server');
const { Client } = createRequire(resolve(SERVER_DIR, 'package.json'))('pg');

let failures = 0;

const check = (label, condition, detail) => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}${condition ? '' : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
  if (!condition) failures += 1;
};

const call = async (path, { method = 'GET', body, token, headers = {} } = {}) => {
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    // A wedged server fails the check instead of hanging the job.
    signal: AbortSignal.timeout(60_000),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: response.status, json };
};

const rest = (token, headers) => call('/rest/companies?limit=1', { token, headers });
const gql = (path, query, token, variables = {}) => call(path, { method: 'POST', body: { query, variables }, token });
const currentUser = (token) => gql('/metadata', '{ currentUser { id currentWorkspace { id } workspaceMember { id userEmail } } }', token);

const main = async (db) => {
  const { workspaceId, workspaceIdB, workspaceIdStaff, apiToken } = JSON.parse(readFileSync(process.env.BOOT_STATE_FILE, 'utf8'));
  const {
    rows: [{ databaseSchema }],
  } = await db.query('SELECT "databaseSchema" FROM core.workspace WHERE id = $1 AND "tenantId" = $2', [
    workspaceId,
    TENANT_A,
  ]);
  const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].count);
  const workspacesBefore = await count('SELECT count(*) FROM core.workspace');

  // First sight, on each transport.
  const admin = randomUUID();
  const firstRest = await rest(orgToken({ sub: admin, roles: ['crm-admin'] }));
  check('first request of a new person over REST is served (200)', firstRest.status === 200, firstRest);

  const member = randomUUID();
  const firstGraphql = await gql('/graphql', '{ companies(first: 1) { edges { node { id } } } }', orgToken({ sub: member }));
  check(
    'first request of a new person over GraphQL is served',
    !firstGraphql.json.errors && Array.isArray(firstGraphql.json.data?.companies?.edges),
    firstGraphql.json,
  );

  const adminUser = await currentUser(orgToken({ sub: admin, roles: ['crm-admin'] }));
  const adminUserAgain = await currentUser(orgToken({ sub: admin, roles: ['crm-admin'], email: 'renamed@example.test' }));
  const adminUserId = adminUser.json.data?.currentUser?.id;
  check(
    'the person resolves to the tenant workspace',
    adminUser.json.data?.currentUser?.currentWorkspace?.id === workspaceId &&
      Boolean(adminUser.json.data?.currentUser?.workspaceMember?.id),
    adminUser.json,
  );
  check(
    'the same (issuer, subject) is the same user, also after an email change',
    Boolean(adminUserId) && adminUserAgain.json.data?.currentUser?.id === adminUserId,
    adminUserAgain.json,
  );

  const sharedEmail = `shared-${randomUUID()}@example.test`;
  const first = await currentUser(orgToken({ sub: randomUUID(), email: sharedEmail }));
  const second = await currentUser(orgToken({ sub: randomUUID(), email: sharedEmail }));
  const viaStaff = await currentUser(staffToken({ sub: randomUUID(), email: sharedEmail }));
  const ids = [first, second, viaStaff].map((result) => result.json.data?.currentUser?.id);
  check(
    'one email under three subjects or issuers is three users, never linked by email',
    ids.every(Boolean) && new Set(ids).size === 3,
    ids,
  );
  check(
    'the fixed binding maps staff tokens to its tenant',
    viaStaff.json.data?.currentUser?.currentWorkspace?.id === workspaceIdStaff,
    viaStaff.json,
  );

  // Concurrent first requests for one subject create one user and member.
  const racer = randomUUID();
  // More requests than the server's database pool has connections (10), so
  // that first-sight locking cannot starve the pool it works from.
  const raced = await Promise.all(Array.from({ length: 30 }, () => rest(orgToken({ sub: racer }))));
  check('concurrent first requests are all served', raced.every((result) => result.status === 200), raced.map((r) => r.status));
  const racerUsers = await db.query(
    'SELECT "userId" FROM core."avoraIdentityBinding" WHERE issuer = $1 AND subject = $2',
    [ORG_ISSUER, racer],
  );
  check('concurrent first requests created one binding', racerUsers.rows.length === 1, racerUsers.rows);
  const racerUserId = racerUsers.rows[0]?.userId;
  check(
    'concurrent first requests created one membership',
    (await count('SELECT count(*) FROM core."userWorkspace" WHERE "userId" = $1', [racerUserId])) === 1,
  );
  check(
    'concurrent first requests created one workspace member',
    (await count(`SELECT count(*) FROM "${databaseSchema}"."workspaceMember" WHERE "userId" = $1`, [racerUserId])) === 1,
  );

  // Roles come from the token on every request.
  const adminToken = () => orgToken({ sub: admin, roles: ['crm-admin'] });
  const roles = await gql('/metadata', '{ getRoles { id label } }', adminToken());
  const adminRoleId = roles.json.data?.getRoles?.find((role) => role.label === 'Admin')?.id;
  const createKey = (token) =>
    gql(
      '/metadata',
      'mutation ($input: CreateApiKeyInput!) { createApiKey(input: $input) { id } }',
      token,
      { input: { name: `oidc ${randomUUID()}`, expiresAt: '2099-01-01T00:00:00Z', roleId: adminRoleId } },
    );
  const asAdmin = await createKey(adminToken());
  check('crm-admin may use an admin-only API', Boolean(asAdmin.json.data?.createApiKey?.id), asAdmin.json);
  const asMember = await createKey(orgToken({ sub: member }));
  check('crm-member may not', !asMember.json.data?.createApiKey?.id, asMember.json);
  const demoted = await createKey(orgToken({ sub: admin, roles: ['crm-member'] }));
  check('removing crm-admin in the identity provider demotes on the next request', !demoted.json.data?.createApiKey?.id, demoted.json);
  const promoted = await createKey(adminToken());
  check('granting it again promotes on the next request', Boolean(promoted.json.data?.createApiKey?.id), promoted.json);

  const usersBefore = await count('SELECT count(*) FROM core."user"');

  const forbidden = [
    ['no role', orgToken({ sub: randomUUID(), roles: [] })],
    ['an unknown role', orgToken({ sub: randomUUID(), roles: ['owner'] })],
    [
      'roles outside the organization entry (flat claim)',
      mint({ ...personClaims({ sub: randomUUID(), roles: [] }), resource_access: { 'avora-crm': { roles: ['crm-admin'] } } }),
    ],
    ['a tenant without a workspace', orgToken({ sub: randomUUID(), tenant: TENANT_C })],
  ];
  for (const [label, token] of forbidden) {
    const result = await rest(token);
    check(`refused with 403: ${label}`, result.status === 403, result);
  }

  const selected = await rest(adminToken(), { 'X-Tenant-Id': TENANT_A });
  check('X-Tenant-Id naming the token holder\'s tenant is served', selected.status === 200, selected);
  const otherSelected = await rest(adminToken(), { 'X-Tenant-Id': TENANT_B });
  check('X-Tenant-Id naming another tenant is refused (403)', otherSelected.status === 403, otherSelected);

  const sub = randomUUID();
  const unauthenticated = [
    ['a forged signature', mint(personClaims({ sub }), { key: strangerKey })],
    ['an unknown key id', mint(personClaims({ sub }), { key: orgKey, kid: 'unknown' })],
    ['the other issuer\'s key', mint(personClaims({ sub }), { key: fixedKey })],
    ['an expired token', orgToken({ sub, exp: now() - 120 })],
    ['a token not yet valid', orgToken({ sub, nbf: now() + 600 })],
    ['an unbound issuer', mint({ ...personClaims({ sub }), iss: `${ISSUER_BASE}/other` })],
    ['an audience without this application', orgToken({ sub, aud: 'account' })],
    ['a client not on the allowlist', orgToken({ sub, azp: 'other-client' })],
    ['an ID token', orgToken({ sub, typ: 'ID' })],
    ['an unverified email', orgToken({ sub, email_verified: false })],
    ['an unsigned token', mint(personClaims({ sub }), { alg: 'none' })],
    ['an HS256 token', mint(personClaims({ sub }), { alg: 'HS256' })],
    ['a token without key id', mint(personClaims({ sub }), { kid: null })],
    ['no organization claim', orgToken({ sub, organization: undefined })],
    ['two organizations', orgToken({ sub, organization: { a: { tenant_id: [TENANT_A] }, b: { tenant_id: [TENANT_B] } } })],
    ['an organization without tenant_id', orgToken({ sub, organization: { acme: {} } })],
    ['an organization alias that is a tenant id, without tenant_id', orgToken({ sub, organization: { [TENANT_A]: {} } })],
    ['a tenant_id that is not a canonical UUID', orgToken({ sub, organization: { acme: { tenant_id: [TENANT_A.toUpperCase()] } } })],
    ['a tenant_id naming the staff tenant', orgToken({ sub, roles: ['crm-admin'], tenant: TENANT_STAFF })],
  ];
  for (const [label, token] of unauthenticated) {
    const result = await rest(token);
    check(`refused with 401: ${label}`, result.status === 401, result);
  }

  const graphqlRefusal = await gql('/graphql', '{ companies(first: 1) { edges { node { id } } } }', orgToken({ sub, exp: now() - 120 }));
  check(
    'GraphQL refuses an invalid token as unauthenticated',
    !graphqlRefusal.json.data?.companies && graphqlRefusal.json.errors?.[0]?.extensions?.code === 'UNAUTHENTICATED',
    graphqlRefusal.json,
  );

  check('refused tokens created no user', (await count('SELECT count(*) FROM core."user"')) === usersBefore);
  check('no workspace was created on the fly', (await count('SELECT count(*) FROM core.workspace')) === workspacesBefore);

  // Tenants never see each other's records.
  const secretName = `Tenant A only ${randomUUID()}`;
  const createdInA = await call('/rest/companies', { method: 'POST', body: { name: secretName }, token: adminToken() });
  check('tenant A creates a record', createdInA.status === 201, createdInA);
  const tenantBAdmin = () => orgToken({ sub: admin, roles: ['crm-admin'], tenant: TENANT_B });
  const asTenantB = await currentUser(tenantBAdmin());
  check(
    'the same person in tenant B\'s organization is served in tenant B\'s workspace',
    asTenantB.json.data?.currentUser?.currentWorkspace?.id === workspaceIdB,
    asTenantB.json,
  );
  const filter = `?filter=name[eq]:${encodeURIComponent(`"${secretName}"`)}`;
  const seenFromB = await call(`/rest/companies${filter}`, { token: tenantBAdmin() });
  check(
    'tenant B does not see tenant A\'s record',
    seenFromB.status === 200 && Array.isArray(seenFromB.json.data?.companies) && seenFromB.json.data.companies.length === 0,
    seenFromB,
  );
  const seenFromA = await call(`/rest/companies${filter}`, { token: adminToken() });
  check('tenant A does', seenFromA.json.data?.companies?.length === 1, seenFromA);
  const pickedA = await call(`/rest/companies${filter}`, { token: tenantBAdmin(), headers: { 'X-Tenant-Id': TENANT_A } });
  check('a tenant B token cannot select tenant A (403)', pickedA.status === 403, pickedA);

  const upstreamKey = await rest(apiToken);
  check('an API key still works on the upstream path', upstreamKey.status === 200, upstreamKey);
};

const db = new Client({ connectionString: process.env.PG_DATABASE_URL });

assertServerBinding();
const keyServer = await startKeyServer();
await db.connect();

try {
  await main(db);
} catch (error) {
  failures += 1;
  console.error(error);
} finally {
  await db.end();
  keyServer.close();
  console.log(failures === 0 ? '\nOIDC bearer checks passed.' : `\n${failures} OIDC bearer check(s) failed.`);
  process.exitCode = failures === 0 ? 0 : 1;
}
