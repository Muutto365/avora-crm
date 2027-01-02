import { Injectable } from '@nestjs/common';

import { ServiceTokenVerifier } from 'src/engine/avora/booking-events/service-token.verifier';
import { parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { parseTenantList } from 'src/engine/avora/identity/tenant-list.util';

export const parseList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

// Off unless a tenant is listed. Reading and writing have client lists of
// their own, apart from each other and from AVORA_EVENT_PRODUCERS: a service
// that may send bookings may not for that reason say what a customer meant.
@Injectable()
export class CommercialStateSettings {
  private readonly tenants = parseTenantList(
    process.env,
    'AVORA_COMMERCIAL_STATE_TENANTS',
  );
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
