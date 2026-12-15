import * as jwt from 'jsonwebtoken';

import {
  JwksKeyStore,
  type FetchJson,
  fetchJsonWithTimeout,
} from 'src/engine/avora/identity/jwks-key-store';
import {
  type OidcBearerConfig,
  type OidcTenantBinding,
} from 'src/engine/avora/identity/oidc-bearer.config';
import {
  type CrmRoleKey,
  readTenantAndRole,
} from 'src/engine/avora/identity/oidc-claims.util';

// Asymmetric algorithms only: a symmetric (HS*) or unsigned token can never
// verify, whatever key material it names.
export const OIDC_ALLOWED_ALGORITHMS: jwt.Algorithm[] = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'ES256',
  'ES384',
];

const CLOCK_TOLERANCE_SECONDS = 60;
const SUBJECT_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

export type VerifiedOidcPerson = {
  issuer: string;
  subject: string;
  tenantId: string;
  role: CrmRoleKey | null;
  email: string | undefined;
  firstName: string;
  lastName: string;
};

export type OidcVerificationResult =
  | { ok: true; person: VerifiedOidcPerson }
  | { ok: false; reason: string };

// Reads the unverified issuer, only to choose which binding verifies the
// token; the binding then checks the issuer again with the signature.
export const peekIssuer = (token: string): string | undefined => {
  const decoded = jwt.decode(token, { json: true });
  const issuer = decoded?.iss;

  return typeof issuer === 'string' ? issuer : undefined;
};

const shortString = (value: unknown, maximumLength: number): string =>
  typeof value === 'string' ? value.slice(0, maximumLength) : '';

export class OidcTokenVerifier {
  private readonly bindingsByIssuer: Map<string, OidcTenantBinding>;
  private readonly fixedTenantIds: Set<string>;
  private readonly keyStores = new Map<string, JwksKeyStore>();

  constructor(
    private readonly config: OidcBearerConfig,
    private readonly fetchJson: FetchJson = fetchJsonWithTimeout,
    private readonly now: () => number = Date.now,
  ) {
    this.bindingsByIssuer = new Map(
      config.bindings.map((binding) => [binding.issuer, binding]),
    );
    this.fixedTenantIds = new Set(
      config.bindings.flatMap((binding) =>
        binding.mode === 'fixed' ? [binding.tenantId] : [],
      ),
    );
  }

  isBoundIssuer(issuer: string | undefined): boolean {
    return issuer !== undefined && this.bindingsByIssuer.has(issuer);
  }

  async verify(token: string): Promise<OidcVerificationResult> {
    const binding = this.bindingsByIssuer.get(peekIssuer(token) ?? '');

    if (binding === undefined) {
      return { ok: false, reason: 'issuer not bound' };
    }

    const decoded = jwt.decode(token, { complete: true });
    const header = decoded?.header;

    if (header === undefined || typeof header.kid !== 'string') {
      return { ok: false, reason: 'no key id' };
    }

    if (!OIDC_ALLOWED_ALGORITHMS.includes(header.alg as jwt.Algorithm)) {
      return { ok: false, reason: 'algorithm not allowed' };
    }

    const storedKey = await this.keyStoreFor(binding).getKey(header.kid);

    if (storedKey === undefined) {
      return { ok: false, reason: 'unknown key id' };
    }

    if (
      storedKey.algorithm !== undefined &&
      storedKey.algorithm !== header.alg
    ) {
      return { ok: false, reason: 'algorithm does not match the key' };
    }

    let claims: jwt.JwtPayload;

    try {
      const verified = jwt.verify(token, storedKey.key, {
        algorithms: [header.alg as jwt.Algorithm],
        issuer: binding.issuer,
        audience: this.config.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        clockTimestamp: Math.floor(this.now() / 1000),
      });

      if (typeof verified !== 'object' || verified === null) {
        return { ok: false, reason: 'payload is not an object' };
      }

      claims = verified;
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.name : 'verification failed',
      };
    }

    if (typeof claims.exp !== 'number') {
      return { ok: false, reason: 'no expiry' };
    }

    if (claims.typ !== 'Bearer') {
      return { ok: false, reason: 'not an access token' };
    }

    if (
      typeof claims.azp !== 'string' ||
      !this.config.allowedClients.includes(claims.azp)
    ) {
      return { ok: false, reason: 'client not allowed' };
    }

    if (typeof claims.sub !== 'string' || !SUBJECT_PATTERN.test(claims.sub)) {
      return { ok: false, reason: 'subject missing or malformed' };
    }

    // A person's token carries neither of the identity provider's
    // service-account marks (a `client_id` claim, a `service-account-`
    // username). With either, it is a service's token, or a token whose marks
    // disagree, and never signs in as a person.
    if (
      claims.client_id !== undefined ||
      (typeof claims.preferred_username === 'string' &&
        claims.preferred_username.startsWith('service-account-'))
    ) {
      return { ok: false, reason: 'service account, not a person' };
    }

    if (claims.email_verified !== true) {
      return { ok: false, reason: 'email not verified' };
    }

    const tenantAndRole = readTenantAndRole(
      binding,
      claims,
      this.config.audience,
    );

    if (!tenantAndRole.ok) {
      return { ok: false, reason: tenantAndRole.reason };
    }

    // A tenant bound to a fixed issuer is served by that issuer only: an
    // organization whose tenant_id names it must not reach it through another
    // one.
    if (
      binding.mode === 'organization' &&
      this.fixedTenantIds.has(tenantAndRole.tenantId)
    ) {
      return { ok: false, reason: 'tenant is bound to another issuer' };
    }

    const email = shortString(claims.email, 254);

    return {
      ok: true,
      person: {
        issuer: binding.issuer,
        subject: claims.sub,
        tenantId: tenantAndRole.tenantId,
        role: tenantAndRole.role,
        email: email.length > 0 ? email : undefined,
        firstName: shortString(claims.given_name, 100),
        lastName: shortString(claims.family_name, 100),
      },
    };
  }

  private keyStoreFor(binding: OidcTenantBinding): JwksKeyStore {
    let store = this.keyStores.get(binding.issuer);

    if (store === undefined) {
      store = new JwksKeyStore(binding.jwksUrl, this.fetchJson, this.now);
      this.keyStores.set(binding.issuer, store);
    }

    return store;
  }
}
