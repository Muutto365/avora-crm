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

// Reads the tenant and the role from already verified claims.
//
// fixed: the tenant is the binding's; roles are the flat client roles.
// organization: the `organization` claim must be an object naming exactly one
// organization, keyed by its alias, which is the tenant id (a UUID). Roles
// are read only from inside that organization's entry: roles anywhere else
// in the token may come from another organization or a direct grant, and
// never count.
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

  const organizations = claims.organization;

  if (!isPlainObject(organizations)) {
    return { ok: false, reason: 'organization claim missing or malformed' };
  }

  const aliases = Object.keys(organizations);

  if (aliases.length !== 1) {
    return {
      ok: false,
      reason:
        aliases.length === 0
          ? 'organization claim is empty'
          : 'organization claim names more than one organization',
    };
  }

  const [alias] = aliases;

  if (!isUuid(alias)) {
    return { ok: false, reason: 'organization alias is not a tenant id' };
  }

  const organization = organizations[alias];

  if (!isPlainObject(organization)) {
    return { ok: false, reason: 'organization entry malformed' };
  }

  return {
    ok: true,
    tenantId: alias,
    role: mapClientRoles(clientRolesIn(organization, clientId)),
  };
};
