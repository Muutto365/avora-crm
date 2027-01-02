import { Injectable } from '@nestjs/common';

import { opportunityIdForLead } from 'src/engine/avora/booking-events/booking-event.util';
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { withoutSource } from 'src/engine/avora/commercial-state/commercial-state.types';
import { type MessageEvent } from 'src/engine/avora/sales-decisions/message-event.util';
import { SalesStore } from 'src/engine/avora/sales-decisions/sales.store';

// This server read another system's event and drew the conclusion itself.
const OWN_ACTOR = 'system:crm';

// What a customer's answer means before anybody has read it: automation waits.
// So it holds also while nothing interprets the answers.
@Injectable()
export class SalesMessagesService {
  constructor(
    private readonly settings: CommercialStateSettings,
    private readonly commercialState: CommercialStateService,
    private readonly store: SalesStore,
  ) {}

  isEnabledFor(tenantId: string): boolean {
    return this.settings.isEnabledFor(tenantId);
  }

  async receive(workspaceId: string, event: MessageEvent): Promise<void> {
    if (event.name === 'delivered') {
      await this.store.recordDelivered(workspaceId, event.messageRef, event.occurredAt);

      return;
    }

    await this.commercialState.recordOfLead(
      { workspaceId, opportunityId: opportunityIdForLead(event.lead.reference) },
      [
        {
          ...withoutSource,
          idempotencyKey: `message:${event.messageId}:${event.name}`,
          kind: event.name === 'received' ? 'reply_received' : 'opted_out',
          code:
            event.name === 'received' && event.isPossibleOptOut ? 'possible_opt_out' : null,
          until: null,
          untilReason: null,
          taskRef: null,
          actor: OWN_ACTOR,
          occurredAt: event.occurredAt,
          sourceRef: event.messageRef,
          supersedesId: null,
        },
      ],
    );
  }
}
