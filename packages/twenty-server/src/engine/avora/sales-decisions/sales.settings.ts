import { Injectable } from '@nestjs/common';

import { ServiceTokenVerifier } from 'src/engine/avora/booking-events/service-token.verifier';
import { parseList } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { isUuid, parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { TenantListError } from 'src/engine/avora/identity/tenant-list.util';
import { MESSAGE_KINDS, type MessageKind } from 'src/engine/avora/sales-decisions/sales.types';

// Entries of the form `<tenant>/<kind>`: sending is turned on per tenant and
// per channel, and for nothing else.
export const parseSendingKinds = (
  env: Record<string, string | undefined>,
): ReadonlySet<string> => {
  const entries = parseList(env.AVORA_SALES_SENDING);
  const isEntry = (entry: string): boolean => {
    const [tenantId, kind, ...rest] = entry.split('/');

    return (
      rest.length === 0 && isUuid(tenantId) && (MESSAGE_KINDS as readonly string[]).includes(kind)
    );
  };

  if (!entries.every(isEntry)) {
    throw new TenantListError(
      'AVORA_SALES_SENDING must be a comma-separated list of <tenant uuid>/<scout_sms|lead_followup_email>',
    );
  }

  return new Set(entries);
};

// A list of clients for each route: whoever may ask for a group may not for
// that reason have a message approved.
@Injectable()
export class SalesSettings {
  private readonly bearerConfig = parseOidcBearerConfig(process.env);
  private readonly sending = parseSendingKinds(process.env);
  readonly assignmentClients = this.verifierFor('AVORA_SALES_ASSIGNMENT_CLIENTS');
  readonly decisionClients = this.verifierFor('AVORA_SALES_DECISION_CLIENTS');
  readonly outcomeClients = this.verifierFor('AVORA_SALES_OUTCOME_CLIENTS');
  readonly promiseClients = this.verifierFor('AVORA_SALES_PROMISE_CLIENTS');

  isSendingEnabled(tenantId: string, kind: MessageKind): boolean {
    return this.sending.has(`${tenantId}/${kind}`);
  }

  private verifierFor(variable: string): ServiceTokenVerifier {
    return new ServiceTokenVerifier(this.bearerConfig, parseList(process.env[variable]));
  }
}
