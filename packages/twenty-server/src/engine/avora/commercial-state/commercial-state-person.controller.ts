import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { activeChanges } from 'src/engine/avora/commercial-state/commercial-state-projection.util';
import {
  parseCorrection,
  parseRelease,
} from 'src/engine/avora/commercial-state/commercial-state-request.util';
import {
  answer,
  assertOpportunityId,
} from 'src/engine/avora/commercial-state/commercial-state-response.util';
import { withoutContact } from 'src/engine/avora/commercial-state/commercial-state-snapshot.util';
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import {
  type Claim,
  type OpportunityKey,
} from 'src/engine/avora/commercial-state/commercial-state.store';
import { type CommercialStateSnapshot } from 'src/engine/avora/commercial-state/commercial-state.types';
import {
  CrmPersonGuard,
  type CrmPersonRequest,
} from 'src/engine/avora/commercial-state/crm-person.guard';
import {
  assignmentResponse,
  loggedDecisionResponse,
} from 'src/engine/avora/sales-decisions/sales-response.util';
import { SalesStore } from 'src/engine/avora/sales-decisions/sales.store';

const claimedByOther = ({ subject, claimedAt }: Claim) =>
  new ConflictException({
    statusCode: 409,
    message: 'claimed_by_other',
    holder: { subject, claimed_at: claimedAt.toISOString() },
  });

// The same state for the people who work the sale: who has it, what is known
// and why, and setting right what was misread.
@Controller('internal/avora/v1/opportunities/:opportunityId')
@UseGuards(CrmPersonGuard)
export class CommercialStatePersonController {
  constructor(
    private readonly commercialState: CommercialStateService,
    private readonly settings: CommercialStateSettings,
    private readonly salesStore: SalesStore,
  ) {}

  @Get('commercial-history')
  async readHistory(
    @Param('opportunityId') opportunityId: string,
    @Req() request: CrmPersonRequest,
  ) {
    return answer(async () => {
      const { key, tenantId, visible } = await this.caller(request, opportunityId, 'read');
      const { snapshot, changes } = await this.commercialState.snapshotWithHistory(tenantId, key);
      const { assignments, decisions } = await this.salesStore.log(key);
      const activeIds = new Set(activeChanges(changes).map(({ id }) => id));

      return {
        state: visible(snapshot),
        changes: [...changes]
          .sort(
            (left, right) =>
              Number(right.resultingVersion) - Number(left.resultingVersion) ||
              right.occurredAt.getTime() - left.occurredAt.getTime(),
          )
          .map((change) => ({
            id: change.id,
            kind: change.kind,
            code: change.code,
            until: change.until,
            until_reason: change.untilReason,
            task_ref: change.taskRef,
            actor: change.actor,
            occurred_at: change.occurredAt.toISOString(),
            recorded_at: change.recordedAt.toISOString(),
            version: Number(change.resultingVersion),
            source_ref: change.sourceRef,
            turn: change.sourceTurn,
            start: change.spanStart,
            end: change.spanEnd,
            revision: change.revision,
            supersedes_id: change.supersedesId,
            superseded: !activeIds.has(change.id),
          })),
        assignments: assignments.map(assignmentResponse),
        decisions: decisions.map(loggedDecisionResponse),
      };
    });
  }

  @Post('claim')
  @HttpCode(200)
  async claim(@Param('opportunityId') opportunityId: string, @Req() request: CrmPersonRequest) {
    return answer(async () => {
      const { key, tenantId, subject, visible } = await this.caller(request, opportunityId, 'update');
      const { isHeldByCaller, claim, messagesInFlight } = await this.commercialState.claim(
        key,
        subject,
      );

      if (!isHeldByCaller) {
        throw claimedByOther(claim);
      }

      return {
        state: visible(await this.commercialState.snapshot(tenantId, key)),
        messages_in_flight: messagesInFlight.map(({ decisionId, kind, expiresAt }) => ({
          decision_id: decisionId,
          kind,
          expires_at: expiresAt.toISOString(),
        })),
      };
    });
  }

  @Post('release')
  @HttpCode(200)
  async release(
    @Param('opportunityId') opportunityId: string,
    @Req() request: CrmPersonRequest,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const { key, tenantId, subject, visible } = await this.caller(request, opportunityId, 'update');
      const heldBy = parseRelease(body, subject);
      const result = await this.commercialState.release(key, { subject, heldBy });

      if (!result.isReleased) {
        throw claimedByOther(result.claim);
      }

      return { state: visible(await this.commercialState.snapshot(tenantId, key)) };
    });
  }

  @Post('corrections')
  @HttpCode(200)
  async correct(
    @Param('opportunityId') opportunityId: string,
    @Req() request: CrmPersonRequest,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const { key, tenantId, subject, visible } = await this.caller(request, opportunityId, 'update');
      const { change, expectedVersion } = parseCorrection(body, {
        tenantId,
        subject,
        now: Date.now(),
      });
      const { id, status } = await this.commercialState.correct(key, change, expectedVersion);

      if (status === 'conflict') {
        throw new ConflictException('idempotency_conflict');
      }

      if (status === 'unknown_supersedes') {
        throw new UnprocessableEntityException('unknown_supersedes');
      }

      return { id, status, state: visible(await this.commercialState.snapshot(tenantId, key)) };
    });
  }

  private async caller(
    { crmPerson }: CrmPersonRequest,
    opportunityId: string,
    need: 'read' | 'update',
  ): Promise<{
    key: OpportunityKey;
    tenantId: string;
    subject: string;
    visible: (snapshot: CommercialStateSnapshot) => CommercialStateSnapshot;
  }> {
    if (!isDefined(crmPerson)) {
      throw new UnauthorizedException();
    }

    const { workspaceId, tenantId, userWorkspaceId, subject } = crmPerson;

    if (!isDefined(tenantId) || !this.settings.isEnabledFor(tenantId)) {
      throw new NotFoundException('not_enabled');
    }

    assertOpportunityId(opportunityId);

    const { canRead, canUpdate, canReadPeople } = await this.commercialState.opportunityPermissions(
      workspaceId,
      userWorkspaceId,
    );

    if (!(need === 'read' ? canRead : canUpdate)) {
      throw new ForbiddenException();
    }

    return {
      key: { workspaceId, opportunityId },
      tenantId,
      subject,
      visible: (snapshot) => (canReadPeople ? snapshot : withoutContact(snapshot)),
    };
  }
}
