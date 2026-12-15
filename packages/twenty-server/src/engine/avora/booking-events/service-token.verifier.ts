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
import { OIDC_ALLOWED_ALGORITHMS } from 'src/engine/avora/identity/oidc-token-verifier';

// Another service calling this server as itself (client credentials), never
// a person. A service account is recognised by both of the identity
// provider's marks naming the token's client (`azp`): the `client_id` claim
// equals it and `preferred_username` is `service-account-<azp>`. A token
// with one mark only, or marks naming another client, is refused, and so
// is a delegated token (one with an `act` claim).
//
// The tenant is the binding's: only a `fixed` binding (one issuer, one
// tenant) serves services today, because a service account carries no
// organization claim.

const CLOCK_TOLERANCE_SECONDS = 60;

export type VerifiedService = { client: string; tenantId: string };

export type ServiceVerificationResult =
  | { ok: true; service: VerifiedService }
  | { ok: false; reason: string };

export const parseEventProducers = (
  env: Record<string, string | undefined>,
): string[] =>
  (env.AVORA_EVENT_PRODUCERS ?? '')
    .split(',')
    .map((client) => client.trim())
    .filter((client) => client.length > 0);

export const serviceClientFromClaims = (
  claims: jwt.JwtPayload,
): string | undefined => {
  const client = claims.azp;

  if (typeof client !== 'string' || client.length === 0) {
    return undefined;
  }

  return claims.client_id === client &&
    claims.preferred_username === `service-account-${client}`
    ? client
    : undefined;
};

export class ServiceTokenVerifier {
  private readonly bindingsByIssuer: Map<string, OidcTenantBinding>;
  private readonly keyStores = new Map<string, JwksKeyStore>();

  constructor(
    private readonly config: OidcBearerConfig,
    private readonly producers: readonly string[],
    private readonly fetchJson: FetchJson = fetchJsonWithTimeout,
    private readonly now: () => number = Date.now,
  ) {
    this.bindingsByIssuer = new Map(
      config.bindings.map((binding) => [binding.issuer, binding]),
    );
  }

  async verify(token: string): Promise<ServiceVerificationResult> {
    const unverified = jwt.decode(token, { complete: true });
    const header = unverified?.header;
    const payload = unverified?.payload;
    const issuer =
      typeof payload === 'object' && payload !== null ? payload.iss : undefined;
    const binding = this.bindingsByIssuer.get(
      typeof issuer === 'string' ? issuer : '',
    );

    if (binding === undefined) {
      return { ok: false, reason: 'issuer not bound' };
    }

    if (binding.mode !== 'fixed') {
      return { ok: false, reason: 'issuer serves no services' };
    }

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

    // A token carrying `act` acts for someone else (token exchange, a run
    // token): it is not the service calling as itself.
    if (claims.act !== undefined) {
      return { ok: false, reason: 'delegated token' };
    }

    const client = serviceClientFromClaims(claims);

    if (client === undefined) {
      return { ok: false, reason: 'not a service account' };
    }

    if (!this.producers.includes(client)) {
      return { ok: false, reason: 'client not allowed' };
    }

    return { ok: true, service: { client, tenantId: binding.tenantId } };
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
