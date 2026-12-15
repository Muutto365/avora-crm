import { generateKeyPairSync, type KeyObject } from 'crypto';

import * as jwt from 'jsonwebtoken';

import {
  parseEventProducers,
  ServiceTokenVerifier,
} from 'src/engine/avora/booking-events/service-token.verifier';
import { type OidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';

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
const NOW = 1_800_000_000_000;

const fixedKey = makeKey('fixed-1');
const orgKey = makeKey('org-1');

const config: OidcBearerConfig = {
  audience: 'avora-crm',
  allowedClients: ['staff-client'],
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

const keySets: Record<string, { keys: object[] }> = {
  'https://keys.example.test/fixed': { keys: [fixedKey.jwk] },
  'https://keys.example.test/organizations': { keys: [orgKey.jwk] },
};

const verifier = new ServiceTokenVerifier(
  config,
  ['booking'],
  async (url) => keySets[url],
  () => NOW,
);

const serviceClaims = (overrides: Record<string, unknown> = {}) => ({
  iss: FIXED_ISSUER,
  sub: 'c2a1b3d4-1111-4222-8333-944455556666',
  aud: ['avora-crm'],
  azp: 'booking',
  client_id: 'booking',
  preferred_username: 'service-account-booking',
  typ: 'Bearer',
  iat: NOW / 1000 - 10,
  exp: NOW / 1000 + 300,
  ...overrides,
});

const sign = (
  claims: Record<string, unknown>,
  key: { kid: string; privateKey: KeyObject } = fixedKey,
) =>
  jwt.sign(JSON.parse(JSON.stringify(claims)), key.privateKey, {
    algorithm: 'RS256',
    keyid: key.kid,
  });

describe('ServiceTokenVerifier', () => {
  it('accepts a listed service account of a fixed binding, with its tenant', async () => {
    expect(await verifier.verify(sign(serviceClaims()))).toEqual({
      ok: true,
      service: { client: 'booking', tenantId: FIXED_TENANT },
    });
  });

  it('refuses a person (no service-account mark)', async () => {
    const result = await verifier.verify(
      sign(serviceClaims({ client_id: undefined, preferred_username: 'someone' })),
    );

    expect(result).toEqual({ ok: false, reason: 'not a service account' });
  });

  it('refuses a token with one mark only, or marks naming another client', async () => {
    for (const overrides of [
      { client_id: undefined },
      { preferred_username: 'someone' },
      { client_id: 'other' },
      { preferred_username: 'service-account-other' },
    ]) {
      expect(await verifier.verify(sign(serviceClaims(overrides)))).toEqual({
        ok: false,
        reason: 'not a service account',
      });
    }
  });

  it('refuses a delegated token (an act claim), even of a listed service', async () => {
    expect(
      await verifier.verify(sign(serviceClaims({ act: { sub: 'someone-else' } }))),
    ).toEqual({ ok: false, reason: 'delegated token' });
  });

  it('refuses a service that is not listed', async () => {
    const claims = serviceClaims({
      azp: 'other',
      client_id: 'other',
      preferred_username: 'service-account-other',
    });

    expect(await verifier.verify(sign(claims))).toEqual({
      ok: false,
      reason: 'client not allowed',
    });
  });

  it('refuses another audience, an expired token and an unbound issuer', async () => {
    expect(
      (await verifier.verify(sign(serviceClaims({ aud: ['account'] })))).ok,
    ).toBe(false);
    expect(
      (await verifier.verify(sign(serviceClaims({ exp: NOW / 1000 - 600 })))).ok,
    ).toBe(false);
    expect(
      await verifier.verify(
        sign(serviceClaims({ iss: 'https://id.example.test/elsewhere' })),
      ),
    ).toEqual({ ok: false, reason: 'issuer not bound' });
  });

  it('refuses services from an organization binding, which carries no tenant for them', async () => {
    expect(
      await verifier.verify(sign(serviceClaims({ iss: ORG_ISSUER }), orgKey)),
    ).toEqual({ ok: false, reason: 'issuer serves no services' });
  });

  it('reads the producer list', () => {
    expect(parseEventProducers({ AVORA_EVENT_PRODUCERS: ' booking, other ,' })).toEqual([
      'booking',
      'other',
    ]);
    expect(parseEventProducers({})).toEqual([]);
  });
});
