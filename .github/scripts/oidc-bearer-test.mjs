// End-to-end checks of the OIDC bearer path against a running server.
//
// Plays the identity provider: generates signing keys at run time (nothing
// here is a committed secret), serves them as key sets on loopback, and
// mints access tokens. The server must be started with
//   AVORA_TENANT_BINDINGS = the two bindings in BINDINGS below
//   AVORA_OIDC_CLIENTS    = staff-client,tenant-client
// The workspace from boot-test.mjs (BOOT_STATE_FILE) is given tenant A
// directly in the database; tenant B has no workspace.
//
// Usage: BOOT_STATE_FILE=... PG_DATABASE_URL=... node oidc-bearer-test.mjs

import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const KEYS_PORT = 8099;
const ISSUER_BASE = `http://127.0.0.1:${KEYS_PORT}`;
const FIXED_ISSUER = `${ISSUER_BASE}/fixed`;
const ORG_ISSUER = `${ISSUER_BASE}/organizations`;
const TENANT_A = 'a1b2c3d4-0000-4000-8000-00000000000a';
const TENANT_B = 'a1b2c3d4-0000-4000-8000-00000000000b';
// The fixed (staff) binding's tenant; no workspace serves it in this run.
const TENANT_STAFF = 'a1b2c3d4-0000-4000-8000-00000000000f';

// The workflow's server environment must bind exactly these.
const BINDINGS = [
  { issuer: FIXED_ISSUER, jwks_url: `${FIXED_ISSUER}/keys`, mode: 'fixed', tenant_id: TENANT_STAFF },
  { issuer: ORG_ISSUER, jwks_url: `${ORG_ISSUER}/keys`, mode: 'organization' },
];

const SERVER_DIR = resolve('packages/twenty-server');
const { Client } = createRequire(resolve(SERVER_DIR, 'package.json'))('pg');

let failures = 0;

const check = (label, condition, detail) => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}${condition ? '' : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
  if (!condition) failures += 1;
};

const makeKey = (kid) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
};

const fixedKey = makeKey(`fixed-${randomUUID()}`);
const orgKey = makeKey(`org-${randomUUID()}`);
const strangerKey = { ...makeKey('stranger'), kid: orgKey.kid };

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

const mint = (claims, { key = orgKey, alg = 'RS256', kid = key.kid } = {}) => {
  const header = { alg, typ: 'JWT', ...(kid === null ? {} : { kid }) };
  const signingInput = `${encode(header)}.${encode(claims)}`;
  let signature = '';
  if (alg === 'RS256') signature = sign('sha256', Buffer.from(signingInput), key.privateKey).toString('base64url');
  if (alg === 'HS256') signature = createHmac('sha256', 'shared-secret').update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
};

const now = () => Math.floor(Date.now() / 1000);

const personClaims = ({ issuer = ORG_ISSUER, sub, roles = ['crm-member'], tenant = TENANT_A, email, ...overrides }) => ({
  iss: issuer,
  sub,
  aud: ['avora-crm', 'account'],
  azp: issuer === FIXED_ISSUER ? 'staff-client' : 'tenant-client',
  typ: 'Bearer',
  iat: now(),
  exp: now() + 600,
  email: email ?? `${sub}@example.test`,
  email_verified: true,
  given_name: 'Test',
  family_name: sub.slice(0, 8),
  ...(issuer === FIXED_ISSUER
    ? { resource_access: { 'avora-crm': { roles } } }
    : { organization: { [tenant]: { id: randomUUID(), resource_access: { 'avora-crm': { roles } } } } }),
  ...overrides,
});

const orgToken = (options) => mint(personClaims(options), { key: orgKey });
const staffToken = (options) => mint(personClaims({ issuer: FIXED_ISSUER, ...options }), { key: fixedKey });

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

const keyServer = createServer((request, response) => {
  const sets = { '/fixed/keys': [fixedKey.jwk], '/organizations/keys': [orgKey.jwk] };
  const keys = sets[request.url];
  response.writeHead(keys ? 200 : 404, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(keys ? { keys } : { error: 'not found' }));
});

const main = async (db) => {
  const configured = JSON.parse(process.env.AVORA_TENANT_BINDINGS ?? '[]');
  check('the server is bound to this test issuer', JSON.stringify(configured) === JSON.stringify(BINDINGS), configured);

  const { workspaceId, apiToken } = JSON.parse(readFileSync(process.env.BOOT_STATE_FILE, 'utf8'));
  const {
    rows: [{ databaseSchema }],
  } = await db.query('UPDATE core.workspace SET "tenantId" = $1 WHERE id = $2 RETURNING "databaseSchema"', [
    TENANT_A,
    workspaceId,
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
  const third = await currentUser(orgToken({ sub: randomUUID(), email: sharedEmail }));
  const ids = [first, second, third].map((result) => result.json.data?.currentUser?.id);
  check(
    'one email under three subjects is three users, never linked by email',
    ids.every(Boolean) && new Set(ids).size === 3,
    ids,
  );
  const viaStaff = await rest(staffToken({ sub: randomUUID(), email: sharedEmail }));
  check(
    'the fixed binding maps staff tokens to its own tenant (not provisioned here: 403)',
    viaStaff.status === 403,
    viaStaff,
  );

  // Concurrent first requests for one subject create one user and member.
  // More requests than the server's database pool has connections (10), so
  // that first-sight locking cannot starve the pool it works from.
  const racer = randomUUID();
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
    ['a tenant without a workspace', orgToken({ sub: randomUUID(), tenant: TENANT_B })],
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
    ['two organizations', orgToken({ sub, organization: { [TENANT_A]: {}, [TENANT_B]: {} } })],
    ['an organization alias that is not a tenant id', orgToken({ sub, organization: { acme: {} } })],
    [
      'an organization alias naming the staff tenant',
      orgToken({ sub, roles: ['crm-admin'], tenant: TENANT_STAFF }),
    ],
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

  const upstreamKey = await rest(apiToken);
  check('an API key still works on the upstream path', upstreamKey.status === 200, upstreamKey);
};

const db = new Client({ connectionString: process.env.PG_DATABASE_URL });

await new Promise((resolveListen) => keyServer.listen(KEYS_PORT, '127.0.0.1', resolveListen));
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
