import { isNonEmptyString } from '@sniptt/guards';

// A binding says how a verified token from one issuer maps to a tenant:
// `fixed` maps every token of the issuer to one tenant; `organization` maps a
// token to the single organization its `organization` claim names.
export type OidcTenantBinding =
  | { issuer: string; jwksUrl: string; mode: 'fixed'; tenantId: string }
  | { issuer: string; jwksUrl: string; mode: 'organization' };

export type OidcBearerConfig = {
  bindings: OidcTenantBinding[];
  audience: string;
  allowedClients: string[];
};

export const OIDC_DEFAULT_AUDIENCE = 'avora-crm';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class OidcBearerConfigError extends Error {}

const fail = (message: string): never => {
  throw new OidcBearerConfigError(message);
};

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_PATTERN.test(value);

const parseUrl = (name: string, value: unknown): URL => {
  if (!isNonEmptyString(value)) {
    return fail(`${name} is required`);
  }

  try {
    return new URL(value);
  } catch {
    return fail(`${name} is not a URL`);
  }
};

// The issuer is compared as a string, but a typo'd scheme or host would
// silently match nothing; https is required except on loopback (tests).
const parseIssuer = (index: number, value: unknown): string => {
  const url = parseUrl(`binding ${index}: issuer`, value);
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname);

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    fail(`binding ${index}: issuer must use https`);
  }

  return value as string;
};

// Whoever answers the key-set URL decides which signatures are valid, so
// plain http is allowed only on loopback, or when the operator opts in for
// a network they trust (AVORA_OIDC_ALLOW_HTTP_JWKS=true).
const parseJwksUrl = (
  index: number,
  value: unknown,
  allowHttp: boolean,
): string => {
  const url = parseUrl(`binding ${index}: jwks_url`, value);
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname);

  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && (isLoopback || allowHttp))
  ) {
    fail(
      `binding ${index}: jwks_url must use https (http only on loopback or with AVORA_OIDC_ALLOW_HTTP_JWKS=true)`,
    );
  }

  return url.toString();
};

const parseBinding = (
  index: number,
  raw: unknown,
  allowHttpJwks: boolean,
): OidcTenantBinding => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail(`binding ${index} is not an object`);
  }

  const entry = raw as Record<string, unknown>;
  const allowedKeys = new Set(['issuer', 'jwks_url', 'mode', 'tenant_id']);
  const unknownKeys = Object.keys(entry).filter((key) => !allowedKeys.has(key));

  if (unknownKeys.length > 0) {
    fail(`binding ${index}: unknown keys ${unknownKeys.join(', ')}`);
  }

  const issuer = parseIssuer(index, entry.issuer);
  const jwksUrl = parseJwksUrl(index, entry.jwks_url, allowHttpJwks);

  if (entry.mode === 'fixed') {
    if (!isUuid(entry.tenant_id)) {
      fail(`binding ${index}: tenant_id must be a lowercase UUID`);
    }

    return { issuer, jwksUrl, mode: 'fixed', tenantId: entry.tenant_id as string };
  }

  if (entry.mode === 'organization') {
    if (entry.tenant_id !== undefined) {
      fail(`binding ${index}: tenant_id is only valid with mode "fixed"`);
    }

    return { issuer, jwksUrl, mode: 'organization' };
  }

  return fail(`binding ${index}: mode must be "fixed" or "organization"`);
};

// Absent bindings leave the bearer path off (every bearer from an unbound
// issuer is refused anyway). Anything present but invalid throws, so a
// misconfigured instance does not start.
export const parseOidcBearerConfig = (
  env: Record<string, string | undefined>,
): OidcBearerConfig => {
  const rawBindings = env.AVORA_TENANT_BINDINGS?.trim();
  const rawClients = env.AVORA_OIDC_CLIENTS?.trim();
  const rawAudience = env.AVORA_OIDC_AUDIENCE?.trim();
  const rawAllowHttpJwks = env.AVORA_OIDC_ALLOW_HTTP_JWKS?.trim();

  if (
    isNonEmptyString(rawAllowHttpJwks) &&
    rawAllowHttpJwks !== 'true' &&
    rawAllowHttpJwks !== 'false'
  ) {
    fail('AVORA_OIDC_ALLOW_HTTP_JWKS must be "true" or "false"');
  }

  if (!isNonEmptyString(rawBindings)) {
    if (isNonEmptyString(rawClients) || isNonEmptyString(rawAudience)) {
      fail(
        'AVORA_OIDC_CLIENTS or AVORA_OIDC_AUDIENCE is set without AVORA_TENANT_BINDINGS',
      );
    }

    return {
      bindings: [],
      audience: OIDC_DEFAULT_AUDIENCE,
      allowedClients: [],
    };
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawBindings);
  } catch {
    return fail('AVORA_TENANT_BINDINGS is not valid JSON');
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    return fail('AVORA_TENANT_BINDINGS must be a non-empty JSON array');
  }

  const bindings = parsed.map((raw, index) =>
    parseBinding(index, raw, rawAllowHttpJwks === 'true'),
  );
  const issuers = new Set<string>();

  for (const binding of bindings) {
    if (issuers.has(binding.issuer)) {
      fail(`AVORA_TENANT_BINDINGS binds issuer ${binding.issuer} twice`);
    }

    issuers.add(binding.issuer);
  }

  const serverUrl = env.SERVER_URL?.trim().replace(/\/+$/, '');

  // Upstream's own tokens carry iss = SERVER_URL; a binding with that issuer
  // would let them take the bearer path.
  if (
    isNonEmptyString(serverUrl) &&
    bindings.some(
      (binding) => binding.issuer.replace(/\/+$/, '') === serverUrl,
    )
  ) {
    fail('AVORA_TENANT_BINDINGS must not bind SERVER_URL as an issuer');
  }

  const allowedClients = (rawClients ?? '')
    .split(',')
    .map((client) => client.trim())
    .filter(isNonEmptyString);

  if (allowedClients.length === 0) {
    fail('AVORA_OIDC_CLIENTS is required when AVORA_TENANT_BINDINGS is set');
  }

  return {
    bindings,
    audience: isNonEmptyString(rawAudience) ? rawAudience : OIDC_DEFAULT_AUDIENCE,
    allowedClients,
  };
};
