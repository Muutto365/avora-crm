import { isUuid } from 'src/engine/avora/identity/oidc-bearer.config';

export class TenantListError extends Error {}

// The tenants a setting turns something on for. Empty: none.
export const parseTenantList = (
  env: Record<string, string | undefined>,
  name: string,
): ReadonlySet<string> => {
  const tenants = (env[name] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (!tenants.every(isUuid)) {
    throw new TenantListError(`${name} must be a comma-separated list of lowercase UUIDs`);
  }

  return new Set(tenants);
};
