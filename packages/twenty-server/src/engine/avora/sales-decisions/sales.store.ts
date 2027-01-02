import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';

import { isDefined } from 'twenty-shared/utils';
import { DataSource, type EntityManager, In, IsNull } from 'typeorm';
import { v5 } from 'uuid';

import {
  buildSnapshot,
  type LiveFields,
} from 'src/engine/avora/commercial-state/commercial-state-snapshot.util';
import {
  lockState,
  type OpportunityKey,
} from 'src/engine/avora/commercial-state/commercial-state.store';
import { drawAssignment } from 'src/engine/avora/sales-decisions/assignment.util';
import { AvoraSalesAssignmentEntity } from 'src/engine/avora/sales-decisions/avora-sales-assignment.entity';
import { AvoraSalesDecisionOutcomeEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision-outcome.entity';
import { AvoraSalesDecisionEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision.entity';
import { AvoraSalesExperimentEntity } from 'src/engine/avora/sales-decisions/avora-sales-experiment.entity';
import { decideDispatch } from 'src/engine/avora/sales-decisions/dispatch-policy.util';
import {
  type AssignmentRequest,
  type DecisionRequest,
  type OutcomeRequest,
} from 'src/engine/avora/sales-decisions/sales-request.util';
import { type EarlierMessage, type MessageKind } from 'src/engine/avora/sales-decisions/sales.types';

const NAMESPACE = '0d9a4f0a-6a63-5c35-8a0e-2f8f5f1b7c42';
const SEND_VALID_MILLISECONDS = 2 * 60 * 1000;
const SENDING_ACTIONS = ['SEND', 'SUBSTITUTE'] as const;

const isSending = ({ action }: AvoraSalesDecisionEntity): boolean =>
  (SENDING_ACTIONS as readonly string[]).includes(action);

@Injectable()
export class SalesStore {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  // Found or made, and never changed: the group is fixed before any treatment.
  // undefined: nobody is being enrolled, and nothing is written.
  async assign(
    workspaceId: string,
    request: AssignmentRequest,
  ): Promise<AvoraSalesAssignmentEntity | undefined> {
    const { opportunityId, predecessorId, experimentKey, occurredAt } = request;
    const where = { workspaceId, opportunityId, experimentKey };
    const existing = await this.dataSource.manager.findOneBy(AvoraSalesAssignmentEntity, where);

    if (isDefined(existing)) {
      return existing;
    }

    // One move has one assignment. The earlier lead's is made first if it has
    // none, so the two cannot be drawn apart.
    const inherited = isDefined(predecessorId)
      ? await this.assign(workspaceId, {
          ...request,
          opportunityId: predecessorId,
          predecessorId: null,
        })
      : undefined;
    const experiment = isDefined(inherited)
      ? undefined
      : await this.dataSource.manager.findOne(AvoraSalesExperimentEntity, {
          where: { workspaceId, key: experimentKey },
          order: { version: 'DESC' },
        });

    if (!isDefined(inherited) && experiment?.enrolling !== true) {
      return undefined;
    }

    const assigned = isDefined(inherited)
      ? {
          experimentVersion: inherited.experimentVersion,
          arm: inherited.arm,
          variant: inherited.variant,
          probability: inherited.probability,
          inheritedFromId: inherited.inheritedFromId ?? inherited.id,
        }
      : isDefined(experiment)
        ? {
            experimentVersion: experiment.version,
            ...drawAssignment(
              {
                key: experimentKey,
                version: experiment.version,
                controlProbability: Number(experiment.controlProbability),
                variants: experiment.variants,
              },
              opportunityId,
            ),
            inheritedFromId: null,
          }
        : undefined;

    if (!isDefined(assigned)) {
      return undefined;
    }

    return this.dataSource.transaction(async (manager) => {
      await lockState(manager, { workspaceId, opportunityId });
      await manager
        .createQueryBuilder()
        .insert()
        .into(AvoraSalesAssignmentEntity)
        .values({
          ...where,
          ...assigned,
          id: v5(`assignment/${workspaceId}/${experimentKey}/${opportunityId}`, NAMESPACE),
          occurredAt,
        })
        .orIgnore()
        .updateEntity(false)
        .execute();

      return manager.findOneByOrFail(AvoraSalesAssignmentEntity, where);
    });
  }

  // Judged and written under the lock of the opportunity's state row, which a
  // claim takes as well: whichever comes first, the other sees it.
  //
  // `live` is read before the lock. Reading it under the lock would take a
  // second connection while holding one, and enough of those at once would
  // leave every one waiting for the others.
  async decide(
    key: OpportunityKey,
    request: DecisionRequest,
    context: { tenantId: string; actor: string; live: LiveFields; isSendingEnabled: boolean },
  ): Promise<AvoraSalesDecisionEntity> {
    const { kind, idempotencyKey, policyVersion, occurredAt } = request;
    const where = { workspaceId: key.workspaceId, idempotencyKey };

    return this.dataSource.transaction(async (manager) => {
      const state = await lockState(manager, key);
      const existing = await manager.findOneBy(AvoraSalesDecisionEntity, where);

      if (isDefined(existing)) {
        return this.assertSameQuestion(existing, key, request);
      }

      const assignment = await this.assignmentFor(manager, key, kind);

      // A first question goes only to a sale the experiment gave one: one sent
      // to the control group would spoil the comparison.
      if (kind === 'scout_sms' && assignment?.arm !== 'treatment') {
        throw new ConflictException('not_in_treatment');
      }

      const now = new Date();
      const snapshot = buildSnapshot(context.tenantId, key.opportunityId, context.live, state, []);
      const verdict = decideDispatch({
        kind,
        now,
        expiresAt: request.expiresAt,
        isSendingEnabled: context.isSendingEnabled,
        isPartnerRequest: context.live.isPartnerRequest,
        state: snapshot,
        earlier: await this.earlierMessage(manager, key, kind, now),
        assignment,
      });

      await manager
        .createQueryBuilder()
        .insert()
        .into(AvoraSalesDecisionEntity)
        .values({
          ...key,
          ...verdict,
          id: v5(`decision/${key.workspaceId}/${idempotencyKey}`, NAMESPACE),
          idempotencyKey,
          kind,
          policyVersion,
          stateVersion: String(snapshot.version),
          digest: snapshot.digest,
          actor: context.actor,
          occurredAt,
          decidedAt: now,
          expiresAt: new Date(
            Math.min(now.getTime() + SEND_VALID_MILLISECONDS, request.expiresAt.getTime()),
          ),
        })
        .orIgnore()
        .updateEntity(false)
        .execute();

      // Another opportunity's transaction may have taken the key meanwhile.
      return this.assertSameQuestion(
        await manager.findOneByOrFail(AvoraSalesDecisionEntity, where),
        key,
        request,
      );
    });
  }

  async recordOutcome(
    workspaceId: string,
    decisionId: string,
    { status, messageRef, occurredAt }: OutcomeRequest,
  ): Promise<'recorded' | 'duplicate'> {
    return this.dataSource.transaction(async (manager) => {
      const decision = await manager.findOneBy(AvoraSalesDecisionEntity, {
        id: decisionId,
        workspaceId,
      });

      if (!isDefined(decision)) {
        throw new NotFoundException('decision_not_found');
      }

      await lockState(manager, { workspaceId, opportunityId: decision.opportunityId });

      const existing = await manager.findOneBy(AvoraSalesDecisionOutcomeEntity, { decisionId });

      if (existing?.status === status) {
        return 'duplicate';
      }

      // "Unknown" may be settled later; what is known does not change.
      if (!isSending(decision) || (isDefined(existing) && existing.status !== 'unknown')) {
        throw new ConflictException('outcome_conflict');
      }

      await manager.upsert(
        AvoraSalesDecisionOutcomeEntity,
        { decisionId, status, messageRef, occurredAt },
        ['decisionId'],
      );

      return 'recorded';
    });
  }

  // Beside what the sender reported, which it reports as soon as it has sent:
  // a delivery of a message nobody reported is of no decision here.
  async recordDelivered(workspaceId: string, messageRef: string, deliveredAt: Date): Promise<void> {
    const { manager } = this.dataSource;

    for (const outcome of await manager.findBy(AvoraSalesDecisionOutcomeEntity, {
      messageRef,
      status: 'sent',
      deliveredAt: IsNull(),
    })) {
      if (await manager.existsBy(AvoraSalesDecisionEntity, { id: outcome.decisionId, workspaceId })) {
        await manager.update(
          AvoraSalesDecisionOutcomeEntity,
          { decisionId: outcome.decisionId },
          { deliveredAt },
        );
      }
    }
  }

  async log({ workspaceId, opportunityId }: OpportunityKey): Promise<{
    assignments: AvoraSalesAssignmentEntity[];
    decisions: (AvoraSalesDecisionEntity & { outcome: AvoraSalesDecisionOutcomeEntity | null })[];
  }> {
    const where = { workspaceId, opportunityId };
    const { manager } = this.dataSource;
    const decisions = await manager.find(AvoraSalesDecisionEntity, {
      where,
      order: { decidedAt: 'DESC' },
    });
    const outcomes = await this.outcomesOf(manager, decisions);

    return {
      assignments: await manager.findBy(AvoraSalesAssignmentEntity, where),
      decisions: decisions.map((decision) => ({
        ...decision,
        outcome: outcomes.get(decision.id) ?? null,
      })),
    };
  }

  // A version is fixed once made: another split or another set of variants is
  // another version, and never one that enrols by itself.
  async defineExperiment(
    definition: Pick<
      AvoraSalesExperimentEntity,
      'workspaceId' | 'key' | 'messageKind' | 'controlProbability' | 'variants' | 'policyVersion'
    >,
  ): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      const latest = await manager.findOne(AvoraSalesExperimentEntity, {
        where: { workspaceId: definition.workspaceId, key: definition.key },
        order: { version: 'DESC' },
      });
      const version = (latest?.version ?? 0) + 1;

      await manager.insert(AvoraSalesExperimentEntity, { ...definition, version });

      return version;
    });
  }

  async setEnrolling(
    { workspaceId, key, version }: { workspaceId: string; key: string; version: number },
    enrolling: boolean,
  ): Promise<boolean> {
    const { affected } = await this.dataSource.manager.update(
      AvoraSalesExperimentEntity,
      { workspaceId, key, version },
      { enrolling },
    );

    return affected === 1;
  }

  private assertSameQuestion(
    decision: AvoraSalesDecisionEntity,
    { opportunityId }: OpportunityKey,
    { kind, policyVersion }: DecisionRequest,
  ): AvoraSalesDecisionEntity {
    if (
      decision.opportunityId !== opportunityId ||
      decision.kind !== kind ||
      decision.policyVersion !== policyVersion
    ) {
      throw new ConflictException('idempotency_conflict');
    }

    return decision;
  }

  private async assignmentFor(
    manager: EntityManager,
    { workspaceId, opportunityId }: OpportunityKey,
    messageKind: MessageKind,
  ): Promise<AvoraSalesAssignmentEntity | null> {
    const experiments = await manager.findBy(AvoraSalesExperimentEntity, {
      workspaceId,
      messageKind,
    });

    return manager.findOne(AvoraSalesAssignmentEntity, {
      where: {
        workspaceId,
        opportunityId,
        experimentKey: In([...new Set(experiments.map(({ key }) => key))]),
      },
      order: { assignedAt: 'DESC' },
    });
  }

  private async earlierMessage(
    manager: EntityManager,
    { workspaceId, opportunityId }: OpportunityKey,
    kind: MessageKind,
    now: Date,
  ): Promise<EarlierMessage> {
    const decisions = await manager.findBy(AvoraSalesDecisionEntity, {
      workspaceId,
      opportunityId,
      kind,
      action: In([...SENDING_ACTIONS]),
    });
    const outcomes = await this.outcomesOf(manager, decisions);
    const statuses = decisions.map(({ id }) => outcomes.get(id)?.status);
    const inFlight = decisions
      .filter(({ id, expiresAt }) => !outcomes.has(id) && expiresAt > now)
      .map(({ expiresAt }) => expiresAt.getTime());

    return {
      inFlightUntil: inFlight.length > 0 ? new Date(Math.max(...inFlight)) : null,
      hasBeenSent: statuses.includes('sent'),
      isOutcomeUnknown: statuses.includes('unknown'),
    };
  }

  private async outcomesOf(
    manager: EntityManager,
    decisions: readonly AvoraSalesDecisionEntity[],
  ): Promise<Map<string, AvoraSalesDecisionOutcomeEntity>> {
    const outcomes = await manager.findBy(AvoraSalesDecisionOutcomeEntity, {
      decisionId: In(decisions.map(({ id }) => id)),
    });

    return new Map(outcomes.map((outcome) => [outcome.decisionId, outcome]));
  }
}
