// A stand-in OIDC identity provider for the CI checks: signing keys, the
// key sets the server fetches, and access tokens shaped as the platform's
// identity provider issues them.
//
// Keys are generated at run time into the file TEST_ISSUER_KEYS_FILE names
// (outside the checkout), never committed, and shared by every script of
// one run: the server caches the key set it fetched first.

import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

export const KEYS_PORT = 8099;
export const ISSUER_BASE = `http://127.0.0.1:${KEYS_PORT}`;
export const FIXED_ISSUER = `${ISSUER_BASE}/fixed`;
export const ORG_ISSUER = `${ISSUER_BASE}/organizations`;
export const TENANT_A = 'a1b2c3d4-0000-4000-8000-00000000000a';
export const TENANT_B = 'a1b2c3d4-0000-4000-8000-00000000000b';
// The fixed (staff) binding's own tenant.
export const TENANT_STAFF = 'a1b2c3d4-0000-4000-8000-00000000000f';

// The server's AVORA_TENANT_BINDINGS must be exactly this.
export const BINDINGS = [
  { issuer: FIXED_ISSUER, jwks_url: `${FIXED_ISSUER}/keys`, mode: 'fixed', tenant_id: TENANT_STAFF },
  { issuer: ORG_ISSUER, jwks_url: `${ORG_ISSUER}/keys`, mode: 'organization' },
];

const toKey = ({ kid, pem }) => {
  const privateKey = createPrivateKey(pem);
  const publicJwk = { kty: 'RSA', n: privateKey.export({ format: 'jwk' }).n, e: privateKey.export({ format: 'jwk' }).e };
  return { kid, privateKey, jwk: { ...publicJwk, kid, use: 'sig', alg: 'RS256' } };
};

const newKey = (kid) => ({
  kid,
  pem: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
});

const loadKeys = () => {
  const file = process.env.TEST_ISSUER_KEYS_FILE;
  if (!file) throw new Error('TEST_ISSUER_KEYS_FILE is not set');
  if (!existsSync(file)) {
    writeFileSync(file, JSON.stringify({ fixed: newKey(`fixed-${randomUUID()}`), org: newKey(`org-${randomUUID()}`) }), {
      mode: 0o600,
    });
  }
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  return { fixedKey: toKey(stored.fixed), orgKey: toKey(stored.org) };
};

export const { fixedKey, orgKey } = loadKeys();

// A key the identity provider never published, under a published key id.
export const strangerKey = { ...toKey(newKey(orgKey.kid)) };

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export const mint = (claims, { key = orgKey, alg = 'RS256', kid = key.kid } = {}) => {
  const header = { alg, typ: 'JWT', ...(kid === null ? {} : { kid }) };
  const signingInput = `${encode(header)}.${encode(claims)}`;
  let signature = '';
  if (alg === 'RS256') signature = sign('sha256', Buffer.from(signingInput), key.privateKey).toString('base64url');
  // HS256 keyed with the published public key: the algorithm-confusion attack.
  if (alg === 'HS256') {
    const publicPem = createPublicKey(key.privateKey).export({ type: 'spki', format: 'pem' });
    signature = createHmac('sha256', publicPem).update(signingInput).digest('base64url');
  }
  return `${signingInput}.${signature}`;
};

export const now = () => Math.floor(Date.now() / 1000);

export const personClaims = ({ issuer = ORG_ISSUER, sub, roles = ['crm-member'], tenant = TENANT_A, email, ...overrides }) => ({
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
    // The alias differs from the tenant on purpose: the tenant is the Organization's tenant_id attribute.
    : { organization: { [`org-${tenant.slice(0, 8)}`]: { id: randomUUID(), tenant_id: [tenant], resource_access: { 'avora-crm': { roles } } } } }),
  ...overrides,
});

export const orgToken = (options) => mint(personClaims(options), { key: orgKey });
export const staffToken = (options) => mint(personClaims({ issuer: FIXED_ISSUER, ...options }), { key: fixedKey });

export const startKeyServer = async () => {
  const server = createServer((request, response) => {
    const sets = { '/fixed/keys': [fixedKey.jwk], '/organizations/keys': [orgKey.jwk] };
    const keys = sets[request.url];
    response.writeHead(keys ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(keys ? { keys } : { error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(KEYS_PORT, '127.0.0.1', resolve));
  return server;
};

export const assertServerBinding = () => {
  const configured = process.env.AVORA_TENANT_BINDINGS ?? '';
  if (configured !== JSON.stringify(BINDINGS)) {
    throw new Error(`AVORA_TENANT_BINDINGS does not bind this test issuer: ${configured}`);
  }
};
