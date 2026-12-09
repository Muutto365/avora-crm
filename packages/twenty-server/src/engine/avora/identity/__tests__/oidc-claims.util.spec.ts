import { type OidcTenantBinding } from 'src/engine/avora/identity/oidc-bearer.config';
import {
  readTenantAndRole,
  tenantFromOrganizationClaim,
} from 'src/engine/avora/identity/oidc-claims.util';

// The tenant of an organization token: the Organization's `tenant_id`
// attribute (#15). The vectors are those of
// `avora_iam_client.tenant_from_organization_claim`, case for case.

const TENANT = '3b0c4d1e-7f2a-4c8b-9d6e-1a2b3c4d5e6f';
const ORG_ID = '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';
const OTHER = '0f1e2d3c-4b5a-4697-8877-665544332211';

const org = (alias = 'acme', entry: Record<string, unknown> = {}) => ({
  organization: { [alias]: { id: ORG_ID, ...entry } },
});

const tenantOf = (claims: Record<string, unknown>) => {
  const result = tenantFromOrganizationClaim(claims);

  return result.ok ? result.tenantId : undefined;
};

describe('tenantFromOrganizationClaim', () => {
  it('takes the tenant from the tenant_id attribute', () => {
    expect(tenantOf(org('acme', { tenant_id: [TENANT] }))).toBe(TENANT);
  });

  it('takes the attribute over an alias that differs', () => {
    // The alias is a UUID too, and not the tenant: only the attribute counts.
    expect(tenantOf(org(OTHER, { tenant_id: [TENANT] }))).toBe(TENANT);
  });

  it('never takes the organization id as the tenant', () => {
    expect(tenantOf(org('acme', { tenant_id: [TENANT] }))).not.toBe(ORG_ID);
  });

  const refused: Array<[string, Record<string, unknown>]> = [
    ['no organization claim', {}],
    ['null', { organization: null }],
    ['empty map', { organization: {} }],
    ['empty list', { organization: [] }],
    // The list-of-aliases shape carries no attributes.
    ['alias list', { organization: [TENANT] }],
    ['a string', { organization: 'acme' }],
    [
      'two organizations',
      {
        organization: {
          a: { id: ORG_ID, tenant_id: [TENANT] },
          b: { id: OTHER, tenant_id: [OTHER] },
        },
      },
    ],
    ['null entry', { organization: { acme: null } }],
    ['list entry', { organization: { acme: [TENANT] } }],
    // No fallback to the alias, even when the alias is a canonical UUID.
    ['alias is a UUID, attribute missing', org(TENANT)],
    // No fallback to the Organization id.
    ['only an id', { organization: { acme: { id: TENANT } } }],
    ['null attribute', org('acme', { tenant_id: null })],
    ['attribute not a list', org('acme', { tenant_id: TENANT })],
    ['no value', org('acme', { tenant_id: [] })],
    ['two values', org('acme', { tenant_id: [TENANT, OTHER] })],
    ['the same value twice', org('acme', { tenant_id: [TENANT, TENANT] })],
    ['not a string', org('acme', { tenant_id: [42] })],
    ['not a UUID', org('acme', { tenant_id: ['not-a-uuid'] })],
    ['empty string', org('acme', { tenant_id: [''] })],
    ['upper case', org('acme', { tenant_id: [TENANT.toUpperCase()] })],
    ['no hyphens', org('acme', { tenant_id: [TENANT.replace(/-/g, '')] })],
    ['braces', org('acme', { tenant_id: [`{${TENANT}}`] })],
    ['urn', org('acme', { tenant_id: [`urn:uuid:${TENANT}`] })],
    ['whitespace', org('acme', { tenant_id: [` ${TENANT}`] })],
  ];

  it.each(refused)('refuses %s', (_label, claims) => {
    const result = tenantFromOrganizationClaim(claims);

    expect(result.ok).toBe(false);

    // The reason is for logs and never carries a claim value.
    const reason = result.ok ? '' : result.reason;

    expect(reason.length).toBeGreaterThan(0);
    expect(reason).not.toContain(TENANT);
    expect(reason).not.toContain(TENANT.toUpperCase());
    expect(reason).not.toContain(ORG_ID);
  });

  it('refuses by returning a refusal, never by throwing', () => {
    // The verifier maps every refusal to 401; a throw would escape that path.
    expect(() => tenantFromOrganizationClaim({})).not.toThrow();
    expect(tenantFromOrganizationClaim({}).ok).toBe(false);
  });

  it('ignores other attributes and keys in the entry', () => {
    const claims = org('acme', {
      tenant_id: [TENANT],
      modules: ['sites'],
      signer_user_id: [OTHER],
      groups: ['/admins'],
      resource_access: { x: { roles: ['r'] } },
    });

    expect(tenantOf(claims)).toBe(TENANT);
  });
});

describe('readTenantAndRole', () => {
  const CLIENT = 'avora-crm';
  const STAFF_TENANT = '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a';
  const orgBinding: OidcTenantBinding = {
    issuer: 'https://id.example.test/organizations',
    jwksUrl: 'https://id.example.test/organizations/keys',
    mode: 'organization',
  };
  const fixedBinding: OidcTenantBinding = {
    issuer: 'https://id.example.test/fixed',
    jwksUrl: 'https://id.example.test/fixed/keys',
    mode: 'fixed',
    tenantId: STAFF_TENANT,
  };

  it('reads an organization token tenant from the attribute when the alias differs, with that entry roles', () => {
    const result = readTenantAndRole(
      orgBinding,
      org(OTHER, {
        tenant_id: [TENANT],
        resource_access: { [CLIENT]: { roles: ['crm-admin'] } },
      }),
      CLIENT,
    );

    expect(result).toEqual({ ok: true, tenantId: TENANT, role: 'admin' });
  });

  it('refuses an organization token whose alias is a tenant id but which has no tenant_id', () => {
    const result = readTenantAndRole(orgBinding, org(TENANT), CLIENT);

    expect(result.ok).toBe(false);
  });

  it('keeps the fixed binding: the tenant is the binding, whatever the organization claim says', () => {
    const result = readTenantAndRole(
      fixedBinding,
      {
        ...org('acme', { tenant_id: [TENANT] }),
        resource_access: { [CLIENT]: { roles: ['crm-member'] } },
      },
      CLIENT,
    );

    expect(result).toEqual({
      ok: true,
      tenantId: STAFF_TENANT,
      role: 'member',
    });
  });
});
