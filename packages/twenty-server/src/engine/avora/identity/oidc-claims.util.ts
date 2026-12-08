import {
  isUuid,
  type OidcTenantBinding,
} from 'src/engine/avora/identity/oidc-bearer.config';

export type CrmRoleKey = 'admin' | 'member';

// The identity provider's client roles on this application's client, in
// precedence order: a person holding several gets the first one listed. A
// role not listed here grants nothing.
export const OIDC_CLIENT_ROLE_MAPPING: ReadonlyArray<{
  clientRole: string;
  crmRole: CrmRoleKey;
}> = [
  { clientRole: 'crm-admin', crmRole: 'admin' },
  { clientRole: 'crm-member', crmRole: 'member' },
];

export type OidcClaimsResult =
  | { ok: true; tenantId: string; role: CrmRoleKey | null }
  | { ok: false; reason: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const clientRolesIn = (container: unknown, clientId: string): string[] => {
  if (!isPlainObject(container)) {
    return [];
  }

  const resourceAccess = container.resource_access;

  if (!isPlainObject(resourceAccess)) {
    return [];
  }

  const client = resourceAccess[clientId];

  if (!isPlainObject(client) || !Array.isArray(client.roles)) {
    return [];
  }

  return client.roles.filter(
    (role): role is string => typeof role === 'string',
  );
};

export const mapClientRoles = (roles: string[]): CrmRoleKey | null =>
  OIDC_CLIENT_ROLE_MAPPING.find(({ clientRole }) => roles.includes(clientRole))
    ?.crmRole ?? null;

// The tenant of an organization token: the `tenant_id` attribute of its
// single Organization, never the Organization's id and never its alias. This
// is the same rule, with the same refusals, as
// `avora_iam_client.tenant_from_organization_claim`.
//
// The claim carries every Organization attribute as a list of strings, merged
// into the Organization's entry:
//
//   {"organization": {"<alias>": {"id": "<org uuid>", "tenant_id": ["<tenant uuid>"], ...}}}
//
// It never guesses: no Organization, several, the list-of-aliases shape, or a
// missing, multi-valued, non-list, non-string or non-canonical `tenant_id` are
// all refused. There is no fallback to the alias or the id, even when either
// happens to be a UUID. A reason is for logs only and never carries a claim
// value.
export const ORGANIZATION_CLAIM = 'organization';
export const TENANT_ID_ATTRIBUTE = 'tenant_id';

export type OrganizationTenantResult =
  | { ok: true; tenantId: string; organization: Record<string, unknown> }
  | { ok: false; reason: string };

export const tenantFromOrganizationClaim = (
  claims: Record<string, unknown>,
): OrganizationTenantResult => {
  const value = claims[ORGANIZATION_CLAIM];

  if (!isPlainObject(value) || Object.keys(value).length === 0) {
    return { ok: false, reason: 'the token names no organization' };
  }

  const entries = Object.values(value);

  if (entries.length !== 1) {
    return {
      ok: false,
      reason: 'the token names more than one organization',
    };
  }

  const [organization] = entries;

  if (!isPlainObject(organization)) {
    return { ok: false, reason: 'the organization entry is malformed' };
  }

  const attribute = organization[TENANT_ID_ATTRIBUTE];

  if (attribute === undefined || attribute === null) {
    return {
      ok: false,
      reason: 'the organization in the token has no tenant_id',
    };
  }

  if (!Array.isArray(attribute)) {
    return { ok: false, reason: 'the organization tenant_id is not a list' };
  }

  if (attribute.length !== 1) {
    return {
      ok: false,
      reason: 'the organization tenant_id is not exactly one value',
    };
  }

  const [identifier] = attribute;

  if (typeof identifier !== 'string') {
    return { ok: false, reason: 'the organization tenant_id is not a string' };
  }

  // Canonical only: lowercase, hyphenated, no braces, prefix or whitespace.
  if (!isUuid(identifier)) {
    return {
      ok: false,
      reason: 'the organization tenant_id is not a canonical UUID',
    };
  }

  return { ok: true, tenantId: identifier, organization };
};

// Reads the tenant and the role from already verified claims.
//
// fixed: the tenant is the binding's; roles are the flat client roles.
// organization: the tenant is the single Organization's `tenant_id` attribute
// (tenantFromOrganizationClaim). Roles are read only from inside that
// organization's entry: roles anywhere else in the token may come from
// another organization or a direct grant, and never count.
export const readTenantAndRole = (
  binding: OidcTenantBinding,
  claims: Record<string, unknown>,
  clientId: string,
): OidcClaimsResult => {
  if (binding.mode === 'fixed') {
    return {
      ok: true,
      tenantId: binding.tenantId,
      role: mapClientRoles(clientRolesIn(claims, clientId)),
    };
  }

  const tenant = tenantFromOrganizationClaim(claims);

  if (!tenant.ok) {
    return tenant;
  }

  return {
    ok: true,
    tenantId: tenant.tenantId,
    role: mapClientRoles(clientRolesIn(tenant.organization, clientId)),
  };
};
