import { Injectable } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { opportunityIdForLead } from 'src/engine/avora/booking-events/booking-event.util';
import {
  CommercialStateService,
  OpportunityNotFoundError,
} from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { type OpportunityKey } from 'src/engine/avora/commercial-state/commercial-state.store';
import {
  type CommercialChange,
  withoutSource,
} from 'src/engine/avora/commercial-state/commercial-state.types';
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
      const isRecorded = await this.store.recordDelivered(workspaceId, {
        messageRef: event.messageRef,
        deliveredAt: event.occurredAt,
        sentFor: isDefined(event.lead) ? opportunityIdForLead(event.lead.reference) : undefined,
      });

      // Refused, so that it is delivered again.
      if (!isRecorded) {
        throw new Error('Delivered before its sending was reported');
      }

      return;
    }

    if (event.name === 'ambiguous') {
      const opportunityIds = new Set(
        event.candidates.map(({ reference }) => opportunityIdForLead(reference)),
      );

      for (const opportunityId of opportunityIds) {
        await this.record({ workspaceId, opportunityId }, event, {
          // The same message is one change of each.
          idempotencyKey: `message:${event.messageId}:ambiguous:${opportunityId}`,
          kind: 'reply_received',
          code: 'ambiguous',
        });
      }

      return;
    }

    await this.record(
      { workspaceId, opportunityId: opportunityIdForLead(event.lead.reference) },
      event,
      {
        idempotencyKey: `message:${event.messageId}:${event.name}`,
        kind: event.name === 'received' ? 'reply_received' : 'opted_out',
        code: event.name === 'received' && event.isPossibleOptOut ? 'possible_opt_out' : null,
      },
    );
  }

  private async record(
    key: OpportunityKey,
    { messageRef, occurredAt }: MessageEvent,
    change: Pick<CommercialChange, 'idempotencyKey' | 'kind' | 'code'>,
  ): Promise<void> {
    try {
      await this.commercialState.recordOfLead(key, [
        {
          ...withoutSource,
          ...change,
          until: null,
          untilReason: null,
          taskRef: null,
          actor: OWN_ACTOR,
          occurredAt,
          sourceRef: messageRef,
          supersedesId: null,
        },
      ]);
    } catch (error) {
      // Erased while it was written: there is nobody left to keep it for.
      if (!(error instanceof OpportunityNotFoundError)) {
        throw error;
      }
    }
  }
}
