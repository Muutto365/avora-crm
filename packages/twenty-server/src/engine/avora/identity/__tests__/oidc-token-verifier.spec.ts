import {
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from 'crypto';

import * as jwt from 'jsonwebtoken';

import {
  JWKS_MIN_REFETCH_INTERVAL_MS,
  type FetchJson,
} from 'src/engine/avora/identity/jwks-key-store';
import { type OidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { OidcTokenVerifier } from 'src/engine/avora/identity/oidc-token-verifier';

// Keys are generated per run; nothing here is a committed secret.
const makeKey = (kid: string) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' },
  };
};

const FIXED_ISSUER = 'https://id.example.test/fixed';
const ORG_ISSUER = 'https://id.example.test/organizations';
const FIXED_TENANT = '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a';
const TENANT_A = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const TENANT_B = '7a8b9c0d-1e2f-4a3b-9c5d-6e7f8a9b0c1d';

const fixedKey = makeKey('fixed-1');
const orgKey = makeKey('org-1');
const strangerKey = makeKey('fixed-1');

const config: OidcBearerConfig = {
  audience: 'avora-crm',
  allowedClients: ['staff-client', 'tenant-client'],
  bindings: [
    {
      issuer: FIXED_ISSUER,
      jwksUrl: 'https://keys.example.test/fixed',
      mode: 'fixed',
      tenantId: FIXED_TENANT,
    },
    {
      issuer: ORG_ISSUER,
      jwksUrl: 'https://keys.example.test/organizations',
      mode: 'organization',
    },
  ],
};

const NOW = 1_800_000_000_000;

const keySets: Record<string, { keys: object[] }> = {
  'https://keys.example.test/fixed': { keys: [fixedKey.jwk] },
  'https://keys.example.test/organizations': { keys: [orgKey.jwk] },
};

const makeVerifier = (fetchJson?: FetchJson, now: () => number = () => NOW) =>
  new OidcTokenVerifier(
    config,
    fetchJson ?? (async (url) => keySets[url]),
    now,
  );

const baseClaims = (overrides: Record<string, unknown> = {}) => ({
  iss: FIXED_ISSUER,
  sub: 'b1f0a3c2-1111-4222-8333-944455556666',
  aud: ['avora-crm', 'account'],
  azp: 'staff-client',
  typ: 'Bearer',
  iat: NOW / 1000 - 10,
  exp: NOW / 1000 + 300,
  email: 'person@example.test',
  email_verified: true,
  given_name: 'Test',
  family_name: 'Person',
  resource_access: { 'avora-crm': { roles: ['crm-admin'] } },
  ...overrides,
});

const orgClaims = (overrides: Record<string, unknown> = {}) =>
  baseClaims({
    iss: ORG_ISSUER,
    azp: 'tenant-client',
    resource_access: undefined,
    // The alias deliberately differs from the tenant: the tenant is the
    // tenant_id attribute only.
    organization: {
      'tenant-a': {
        id: '11111111-2222-4333-8444-555555555555',
        tenant_id: [TENANT_A],
        resource_access: { 'avora-crm': { roles: ['crm-member'] } },
      },
    },
    ...overrides,
  });

const sign = (
  claims: Record<string, unknown>,
  key: { kid: string; privateKey: KeyObject } = fixedKey,
  options: jwt.SignOptions = {},
) =>
  // The JSON round trip drops claims a case set to undefined.
  jwt.sign(JSON.parse(JSON.stringify(claims)), key.privateKey, {
    algorithm: 'RS256',
    keyid: key.kid,
    ...options,
  });

const base64Url = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

// The algorithm-confusion attack: an HMAC signature whose secret is the
// issuer's published public key.
const signHmacWithPublicKey = (claims: Record<string, unknown>) => {
  const publicPem = createPublicKey(fixedKey.privateKey)
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const signingInput = `${base64Url({ alg: 'HS256', typ: 'JWT', kid: 'fixed-1' })}.${base64Url(claims)}`;

  return `${signingInput}.${createHmac('sha256', publicPem).update(signingInput).digest('base64url')}`;
};

describe('OidcTokenVerifier', () => {
  it('accepts a valid token of a fixed binding and maps the client role', async () => {
    const result = await makeVerifier().verify(sign(baseClaims()));

    expect(result).toEqual({
      ok: true,
      person: {
        issuer: FIXED_ISSUER,
        subject: 'b1f0a3c2-1111-4222-8333-944455556666',
        tenantId: FIXED_TENANT,
        role: 'admin',
        email: 'person@example.test',
        firstName: 'Test',
        lastName: 'Person',
      },
    });
  });

  it('maps an organization token to its tenant_id attribute and its own roles', async () => {
    const result = await makeVerifier().verify(sign(orgClaims(), orgKey));

    expect(result).toMatchObject({
      ok: true,
      person: { tenantId: TENANT_A, role: 'member' },
    });
  });

  it('ignores flat roles in an organization token', async () => {
    const result = await makeVerifier().verify(
      sign(
        orgClaims({
          resource_access: { 'avora-crm': { roles: ['crm-admin'] } },
          realm_access: { roles: ['crm-admin'] },
          organization: { 'tenant-a': { id: 'x', tenant_id: [TENANT_A] } },
        }),
        orgKey,
      ),
    );

    expect(result).toMatchObject({ ok: true, person: { role: null } });
  });

  it('gives no role for an unknown role, and the higher of two known roles', async () => {
    const unknown = await makeVerifier().verify(
      sign(baseClaims({ resource_access: { 'avora-crm': { roles: ['owner'] } } })),
    );
    const both = await makeVerifier().verify(
      sign(
        baseClaims({
          resource_access: { 'avora-crm': { roles: ['crm-member', 'crm-admin'] } },
        }),
      ),
    );
    const otherClient = await makeVerifier().verify(
      sign(baseClaims({ resource_access: { other: { roles: ['crm-admin'] } } })),
    );

    expect(unknown).toMatchObject({ ok: true, person: { role: null } });
    expect(both).toMatchObject({ ok: true, person: { role: 'admin' } });
    expect(otherClient).toMatchObject({ ok: true, person: { role: null } });
  });

  const refusals: Array<[string, () => string]> = [
    ['a forged signature (same key id, another key)', () => sign(baseClaims(), strangerKey)],
    ['an unknown key id', () => sign(baseClaims(), makeKey('nope'))],
    ['an expired token', () => sign(baseClaims({ exp: NOW / 1000 - 120 }))],
    ['a token not valid yet', () => sign(baseClaims({ nbf: NOW / 1000 + 600 }))],
    ['a token without expiry', () => sign(baseClaims({ exp: undefined }))],
    ['an unbound issuer', () => sign(baseClaims({ iss: 'https://id.example.test/other' }))],
    [
      'a service account (both marks)',
      () =>
        sign(
          baseClaims({
            client_id: 'staff-client',
            preferred_username: 'service-account-staff-client',
          }),
        ),
    ],
    ['a token with a client_id mark only', () => sign(baseClaims({ client_id: 'staff-client' }))],
    [
      'a token with a service-account username only',
      () => sign(baseClaims({ preferred_username: 'service-account-staff-client' })),
    ],
    ['a key of another bound issuer', () => sign(baseClaims(), orgKey)],
    ['an audience without this application', () => sign(baseClaims({ aud: 'account' }))],
    ['a client not on the allowlist', () => sign(baseClaims({ azp: 'other-client' }))],
    ['an ID token', () => sign(baseClaims({ typ: 'ID' }))],
    ['a refresh token', () => sign(baseClaims({ typ: 'Refresh' }))],
    ['an unverified email', () => sign(baseClaims({ email_verified: false }))],
    ['a missing email_verified', () => sign(baseClaims({ email_verified: undefined }))],
    ['a malformed subject', () => sign(baseClaims({ sub: 'a/b' }))],
    [
      'an unsigned token',
      () => `${base64Url({ alg: 'none', kid: 'fixed-1' })}.${base64Url(baseClaims())}.`,
    ],
    [
      'an HS256 token keyed with the issuer\'s public key',
      () => signHmacWithPublicKey(baseClaims()),
    ],
    [
      'a token without key id',
      () => jwt.sign(baseClaims(), fixedKey.privateKey, { algorithm: 'RS256' }),
    ],
    [
      'an algorithm the key does not declare',
      () => sign(baseClaims(), fixedKey, { algorithm: 'PS256' }),
    ],
    ['an organization token without organization', () => sign(orgClaims({ organization: undefined }), orgKey)],
    ['an empty organization claim', () => sign(orgClaims({ organization: {} }), orgKey)],
    [
      'two organizations',
      () =>
        sign(
          orgClaims({
            organization: {
              a: { tenant_id: [TENANT_A] },
              b: { tenant_id: [TENANT_B] },
            },
          }),
          orgKey,
        ),
    ],
    ['an organization list without entries', () => sign(orgClaims({ organization: [TENANT_A] }), orgKey)],
    [
      'an organization without a tenant_id attribute',
      () => sign(orgClaims({ organization: { 'some-company': {} } }), orgKey),
    ],
    [
      'an organization alias that is a tenant id, without a tenant_id attribute',
      () => sign(orgClaims({ organization: { [TENANT_A]: { id: 'x' } } }), orgKey),
    ],
    [
      'a tenant_id that is not a canonical UUID',
      () =>
        sign(
          orgClaims({
            organization: { acme: { tenant_id: [TENANT_A.toUpperCase()] } },
          }),
          orgKey,
        ),
    ],
    [
      'a tenant_id naming a tenant bound to a fixed issuer',
      () =>
        sign(
          orgClaims({
            organization: {
              acme: {
                tenant_id: [FIXED_TENANT],
                resource_access: { 'avora-crm': { roles: ['crm-admin'] } },
              },
            },
          }),
          orgKey,
        ),
    ],
    ['garbage', () => 'not.a.token'],
  ];

  it.each(refusals)('refuses %s', async (_label, makeToken) => {
    const result = await makeVerifier().verify(makeToken());

    expect(result.ok).toBe(false);
  });

  it('refetches keys at most once per interval for unknown key ids, and keeps the last good set', async () => {
    let now = NOW;
    let calls = 0;
    let failing = false;
    const fetchJson: FetchJson = async (url) => {
      calls += 1;
      if (failing) throw new Error('down');

      return keySets[url];
    };
    const verifier = makeVerifier(fetchJson, () => now);

    expect((await verifier.verify(sign(baseClaims()))).ok).toBe(true);
    expect(calls).toBe(1);

    await verifier.verify(sign(baseClaims(), makeKey('rotated')));
    await verifier.verify(sign(baseClaims(), makeKey('rotated-2')));
    expect(calls).toBe(1);

    now += JWKS_MIN_REFETCH_INTERVAL_MS;
    failing = true;
    await verifier.verify(sign(baseClaims(), makeKey('rotated')));
    expect(calls).toBe(2);

    const stillValid = await verifier.verify(
      sign(baseClaims({ exp: now / 1000 + 300 })),
    );

    expect(stillValid.ok).toBe(true);
  });
});
