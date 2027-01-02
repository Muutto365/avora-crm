import { Injectable } from '@nestjs/common';

import { ServiceTokenVerifier } from 'src/engine/avora/booking-events/service-token.verifier';
import { isUuid, parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';

export class CommercialStateConfigError extends Error {}

export const parseList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

export const parseCommercialStateTenants = (
  env: Record<string, string | undefined>,
): ReadonlySet<string> => {
  const tenants = parseList(env.AVORA_COMMERCIAL_STATE_TENANTS);

  if (!tenants.every(isUuid)) {
    throw new CommercialStateConfigError(
      'AVORA_COMMERCIAL_STATE_TENANTS must be a comma-separated list of lowercase UUIDs',
    );
  }

  return new Set(tenants);
};

// Off unless a tenant is listed. Reading and writing have client lists of
// their own, apart from each other and from AVORA_EVENT_PRODUCERS: a service
// that may send bookings may not for that reason say what a customer meant.
@Injectable()
export class CommercialStateSettings {
  private readonly tenants = parseCommercialStateTenants(process.env);
  private readonly bearerConfig = parseOidcBearerConfig(process.env);
  readonly readers = new ServiceTokenVerifier(
    this.bearerConfig,
    parseList(process.env.AVORA_COMMERCIAL_STATE_READERS),
  );
  readonly writers = new ServiceTokenVerifier(
    this.bearerConfig,
    parseList(process.env.AVORA_COMMERCIAL_STATE_WRITERS),
  );

  isEnabledFor(tenantId: string | null | undefined): boolean {
    return typeof tenantId === 'string' && this.tenants.has(tenantId);
  }
}
