import {
  OidcBearerConfigError,
  parseOidcBearerConfig,
} from 'src/engine/avora/identity/oidc-bearer.config';

const TENANT = '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a';

const fixedBinding = {
  issuer: 'https://id.example.test/fixed',
  jwks_url: 'https://keys.internal.test/fixed',
  mode: 'fixed',
  tenant_id: TENANT,
};

const orgBinding = {
  issuer: 'https://id.example.test/organizations',
  jwks_url: 'https://id.example.test/organizations/keys',
  mode: 'organization',
};

const parse = (bindings: unknown, extra: Record<string, string> = {}) =>
  parseOidcBearerConfig({
    AVORA_TENANT_BINDINGS: JSON.stringify(bindings),
    AVORA_OIDC_CLIENTS: 'staff-client, tenant-client',
    SERVER_URL: 'http://localhost:3000',
    ...extra,
  });

describe('parseOidcBearerConfig', () => {
  it('leaves the bearer path off when nothing is configured', () => {
    expect(parseOidcBearerConfig({})).toEqual({
      bindings: [],
      audience: 'avora-crm',
      allowedClients: [],
    });
  });

  it('parses both binding modes, the client list and the default audience', () => {
    expect(parse([fixedBinding, orgBinding])).toEqual({
      audience: 'avora-crm',
      allowedClients: ['staff-client', 'tenant-client'],
      bindings: [
        {
          issuer: 'https://id.example.test/fixed',
          jwksUrl: 'https://keys.internal.test/fixed',
          mode: 'fixed',
          tenantId: TENANT,
        },
        {
          issuer: 'https://id.example.test/organizations',
          jwksUrl: 'https://id.example.test/organizations/keys',
          mode: 'organization',
        },
      ],
    });
  });

  it('accepts a loopback http issuer (tests)', () => {
    expect(
      parse([{ ...fixedBinding, issuer: 'http://127.0.0.1:8099/fixed' }])
        .bindings[0].issuer,
    ).toBe('http://127.0.0.1:8099/fixed');
  });

  it('accepts an http key-set URL on loopback, or off it only when opted in', () => {
    expect(
      parse([{ ...fixedBinding, jwks_url: 'http://127.0.0.1:8099/keys' }])
        .bindings[0].jwksUrl,
    ).toBe('http://127.0.0.1:8099/keys');
    expect(
      parse([{ ...fixedBinding, jwks_url: 'http://keys.internal.test/fixed' }], {
        AVORA_OIDC_ALLOW_HTTP_JWKS: 'true',
      }).bindings[0].jwksUrl,
    ).toBe('http://keys.internal.test/fixed');
  });

  const invalid: Array<[string, () => unknown]> = [
    ['invalid JSON', () => parseOidcBearerConfig({ AVORA_TENANT_BINDINGS: '[', AVORA_OIDC_CLIENTS: 'a' })],
    ['an empty list', () => parse([])],
    ['an object instead of a list', () => parse(fixedBinding)],
    ['an unknown mode', () => parse([{ ...fixedBinding, mode: 'tenant' }])],
    ['a fixed binding without tenant', () => parse([{ ...fixedBinding, tenant_id: undefined }])],
    ['a non-UUID tenant', () => parse([{ ...fixedBinding, tenant_id: 'acme' }])],
    ['an uppercase tenant', () => parse([{ ...fixedBinding, tenant_id: TENANT.toUpperCase() }])],
    ['a tenant on an organization binding', () => parse([{ ...orgBinding, tenant_id: TENANT }])],
    ['an http issuer off loopback', () => parse([{ ...fixedBinding, issuer: 'http://id.example.test/fixed' }])],
    ['an http key-set URL off loopback', () => parse([{ ...fixedBinding, jwks_url: 'http://keys.internal.test/fixed' }])],
    [
      'an http key-set URL with the opt-in off',
      () =>
        parse([{ ...fixedBinding, jwks_url: 'http://keys.internal.test/fixed' }], {
          AVORA_OIDC_ALLOW_HTTP_JWKS: 'false',
        }),
    ],
    ['a malformed opt-in', () => parse([fixedBinding], { AVORA_OIDC_ALLOW_HTTP_JWKS: 'yes' })],
    ['a missing key set URL', () => parse([{ ...fixedBinding, jwks_url: undefined }])],
    ['an unknown key', () => parse([{ ...fixedBinding, roles: 'x' }])],
    ['a duplicate issuer', () => parse([fixedBinding, { ...orgBinding, issuer: fixedBinding.issuer }])],
    ['SERVER_URL as issuer', () => parse([{ ...fixedBinding, issuer: 'http://localhost:3000/' }])],
    ['no allowed clients', () => parse([fixedBinding], { AVORA_OIDC_CLIENTS: ' , ' })],
    ['clients without bindings', () => parseOidcBearerConfig({ AVORA_OIDC_CLIENTS: 'hub' })],
  ];

  it.each(invalid)('refuses %s', (_label, run) => {
    expect(run).toThrow(OidcBearerConfigError);
  });
});
