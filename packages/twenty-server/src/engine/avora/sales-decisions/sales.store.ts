import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';

import { isDefined } from 'twenty-shared/utils';
import { DataSource, type EntityManager, In, IsNull, MoreThan } from 'typeorm';
import { v5 } from 'uuid';

import {
  buildSnapshot,
  type LiveFields,
  NO_RECORD,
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
import {
  type AssignmentRefusal,
  type EarlierMessage,
  type MessageKind,
} from 'src/engine/avora/sales-decisions/sales.types';

const NAMESPACE = '0d9a4f0a-6a63-5c35-8a0e-2f8f5f1b7c42';
const SEND_VALID_MILLISECONDS = 2 * 60 * 1000;
// A sender reports as soon as it has sent. What it has not reported by now it
// will not, and a delivery is not asked for again.
const REPORT_WAIT_MILLISECONDS = 60 * 60 * 1000;
const SENDING_ACTIONS = ['SEND', 'SUBSTITUTE'] as const;

const isSending = ({ action }: AvoraSalesDecisionEntity): boolean =>
  (SENDING_ACTIONS as readonly string[]).includes(action);

const validUntil = (now: Date, expiresAt: Date): Date =>
  new Date(Math.min(now.getTime() + SEND_VALID_MILLISECONDS, expiresAt.getTime()));

// The answer for a sale that was erased. Not logged: nothing may be kept of
// that sale.
export const erasedDecision = (
  tenantId: string,
  { workspaceId, opportunityId }: OpportunityKey,
  { idempotencyKey, policyVersion, expiresAt }: DecisionRequest,
) => ({
  id: v5(`decision/${workspaceId}/${idempotencyKey}`, NAMESPACE),
  action: 'SUPPRESS' as const,
  reason: 'erased' as const,
  templateVariant: null,
  notBefore: null,
  policyVersion,
  stateVersion: '0',
  digest: buildSnapshot(tenantId, opportunityId, NO_RECORD, null, []).digest,
  expiresAt: validUntil(new Date(), expiresAt),
});

@Injectable()
export class SalesStore {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  // Found or made, and never changed: the group is fixed before any treatment.
  // Nothing is written while nobody is being enrolled.
  async assign(
    workspaceId: string,
    request: AssignmentRequest,
  ): Promise<AvoraSalesAssignmentEntity | AssignmentRefusal> {
    const { opportunityId, experimentKey, occurredAt } = request;
    const where = { workspaceId, opportunityId, experimentKey };
    const existing = await this.dataSource.manager.findOneBy(AvoraSalesAssignmentEntity, where);

    if (isDefined(existing)) {
      return existing;
    }

    const experiment = await this.dataSource.manager.findOne(AvoraSalesExperimentEntity, {
      where: { workspaceId, key: experimentKey },
      order: { version: 'DESC' },
    });

    if (experiment?.enrolling !== true) {
      return 'not_enrolling';
    }

    const drawn = drawAssignment(
      {
        key: experimentKey,
        version: experiment.version,
        controlProbability: Number(experiment.controlProbability),
        variants: experiment.variants,
      },
      opportunityId,
    );

    return this.dataSource.transaction(async (manager) => {
      const key = { workspaceId, opportunityId };

      await lockState(manager, key);

      const made = await manager.findOneBy(AvoraSalesAssignmentEntity, where);

      if (isDefined(made)) {
        return made;
      }

      const { messageKind } = experiment;

      if ((await this.groupsOf(manager, key, messageKind)).isControl) {
        return 'control_elsewhere';
      }

      if (await this.mayHaveBeenSent(manager, key, messageKind)) {
        return 'already_contacted';
      }

      await manager
        .createQueryBuilder()
        .insert()
        .into(AvoraSalesAssignmentEntity)
        .values({
          ...where,
          ...drawn,
          experimentVersion: experiment.version,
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

      const { assignment } = await this.groupsOf(manager, key, kind);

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
          expiresAt: validUntil(now, request.expiresAt),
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

  // Beside what the sender reported. false: it may still report this one, and
  // the delivery has to come again.
  async recordDelivered(
    workspaceId: string,
    { messageRef, deliveredAt, sentFor }: {
      messageRef: string;
      deliveredAt: Date;
      sentFor: string | undefined;
    },
  ): Promise<boolean> {
    const { manager } = this.dataSource;
    const reported = await manager.findBy(AvoraSalesDecisionOutcomeEntity, { messageRef });
    const decisions = await manager.findBy(AvoraSalesDecisionEntity, {
      workspaceId,
      id: In(reported.map(({ decisionId }) => decisionId)),
    });

    for (const { id } of decisions) {
      // A message that arrived was sent, whatever its sender could tell.
      await manager.update(
        AvoraSalesDecisionOutcomeEntity,
        { decisionId: id, status: In(['sent', 'unknown']), deliveredAt: IsNull() },
        { status: 'sent', deliveredAt },
      );
    }

    return (
      decisions.length > 0 ||
      !isDefined(sentFor) ||
      !(await this.awaitsReport(manager, { workspaceId, opportunityId: sentFor }))
    );
  }

  private async awaitsReport(manager: EntityManager, key: OpportunityKey): Promise<boolean> {
    const decisions = await manager.findBy(AvoraSalesDecisionEntity, {
      ...key,
      kind: 'scout_sms',
      action: In([...SENDING_ACTIONS]),
      decidedAt: MoreThan(new Date(Date.now() - REPORT_WAIT_MILLISECONDS)),
    });
    const outcomes = await this.outcomesOf(manager, decisions);

    return decisions.some(({ id }) => !outcomes.has(id));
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

  // The group that counts for this kind of message. Being in the control group
  // of any experiment that still enrols outweighs being treated in another.
  private async groupsOf(
    manager: EntityManager,
    { workspaceId, opportunityId }: OpportunityKey,
    messageKind: MessageKind,
  ): Promise<{ assignment: AvoraSalesAssignmentEntity | null; isControl: boolean }> {
    const experiments = await manager.findBy(AvoraSalesExperimentEntity, {
      workspaceId,
      messageKind,
    });
    const enrolling = new Set(
      experiments.filter((experiment) => experiment.enrolling).map(({ key }) => key),
    );
    const assignments = await manager.find(AvoraSalesAssignmentEntity, {
      where: {
        workspaceId,
        opportunityId,
        experimentKey: In([...new Set(experiments.map(({ key }) => key))]),
      },
      order: { assignedAt: 'DESC' },
    });
    const control = assignments.find(
      ({ arm, experimentKey }) => arm === 'control' && enrolling.has(experimentKey),
    );

    return { assignment: control ?? assignments[0] ?? null, isControl: isDefined(control) };
  }

  // Approved, and nobody has said that it did not go.
  private async mayHaveBeenSent(
    manager: EntityManager,
    { workspaceId, opportunityId }: OpportunityKey,
    kind: MessageKind,
  ): Promise<boolean> {
    const decisions = await manager.findBy(AvoraSalesDecisionEntity, {
      workspaceId,
      opportunityId,
      kind,
      action: In([...SENDING_ACTIONS]),
    });
    const outcomes = await this.outcomesOf(manager, decisions);

    return decisions.some(({ id }) => outcomes.get(id)?.status !== 'not_sent');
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
