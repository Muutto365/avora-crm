import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';

import { randomUUID } from 'crypto';

import { isDefined } from 'twenty-shared/utils';
import { DataSource, type EntityManager, In, MoreThan } from 'typeorm';
import { v5 } from 'uuid';

import { AvoraErasedOpportunityEntity } from 'src/engine/avora/commercial-state/avora-erased-opportunity.entity';
import { AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import { projectCommercialState } from 'src/engine/avora/commercial-state/commercial-state-projection.util';
import {
  type CommercialChange,
  isObservationTool,
  RETRACTABLE_KINDS,
  withoutSource,
} from 'src/engine/avora/commercial-state/commercial-state.types';
import { AvoraSalesDecisionOutcomeEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision-outcome.entity';
import { AvoraSalesDecisionEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision.entity';
import { AvoraSalesExperimentEntity } from 'src/engine/avora/sales-decisions/avora-sales-experiment.entity';
import { type MessageKind } from 'src/engine/avora/sales-decisions/sales.types';

export type OpportunityKey = { workspaceId: string; opportunityId: string };

export type Claim = { subject: string; claimedAt: Date };

// A message that was approved before the claim, and may be on its way.
export type MessageInFlight = { decisionId: string; kind: MessageKind; expiresAt: Date };

export type ClaimResult = {
  isHeldByCaller: boolean;
  claim: Claim;
  messagesInFlight: MessageInFlight[];
};

export type ReleaseResult = { isReleased: true } | { isReleased: false; claim: Claim };

// duplicate: recorded before, nothing changed. conflict: the same phrase was
// recorded before with another meaning or for another opportunity; the first
// stands. unknown_supersedes: it names nothing it may replace.
export type ChangeOutcome = {
  id: string | null;
  status: 'recorded' | 'duplicate' | 'conflict' | 'unknown_supersedes';
};

export class VersionConflictError extends Error {
  constructor(readonly version: number) {
    super('The state has changed since it was read');
  }
}

const CHANGE_NAMESPACE = '5e0c1b7e-3f3a-5d0e-9b53-6a5f0d1c8e24';
const CLAIM_ATTEMPTS = 5;

const changeId = (workspaceId: string, idempotencyKey: string): string =>
  v5(`${workspaceId}/${idempotencyKey}`, CHANGE_NAMESPACE);

const nextVersion = { version: () => '"version" + 1', updatedAt: () => 'now()' };

const readClaim = ({
  claimedBySubject,
  claimedAt,
}: AvoraOpportunityCommercialStateEntity): Claim | undefined =>
  isDefined(claimedBySubject) && isDefined(claimedAt)
    ? { subject: claimedBySubject, claimedAt }
    : undefined;

const isSameChange = (
  existing: AvoraOpportunityCommercialChangeEntity,
  opportunityId: string,
  change: CommercialChange,
): boolean =>
  existing.opportunityId === opportunityId &&
  existing.kind === change.kind &&
  existing.code === change.code &&
  existing.until === change.until &&
  existing.untilReason === change.untilReason &&
  existing.taskRef === change.taskRef &&
  existing.supersedesId === change.supersedesId;

const ensureState = async (manager: EntityManager, key: OpportunityKey): Promise<void> => {
  await manager
    .createQueryBuilder()
    .insert()
    .into(AvoraOpportunityCommercialStateEntity)
    .values({ ...key })
    .orIgnore()
    // The defaults would be written back into the key.
    .updateEntity(false)
    .execute();
};

// Every decision about one sale takes this row first, so they happen one after
// another and each sees the one before.
export const lockState = async (
  manager: EntityManager,
  key: OpportunityKey,
): Promise<AvoraOpportunityCommercialStateEntity> => {
  await ensureState(manager, key);

  return manager.findOneOrFail(AvoraOpportunityCommercialStateEntity, {
    where: key,
    lock: { mode: 'pessimistic_write' },
  });
};

// All that is kept of a workspace, with the workspace: no foreign key clears it.
export const eraseWorkspace = async (
  dataSource: DataSource,
  workspaceId: string,
): Promise<void> => {
  await dataSource.transaction(async (manager) => {
    await manager.delete(AvoraOpportunityCommercialStateEntity, { workspaceId });
    await manager.delete(AvoraErasedOpportunityEntity, { workspaceId });
    // A version of an experiment is deleted in no other way.
    await manager.query(`SELECT set_config('avora.erased_workspace', $1, true)`, [workspaceId]);
    await manager.delete(AvoraSalesExperimentEntity, { workspaceId });
  });
};

// The only writer of these tables. Every change of a state raises its
// version in the transaction that records why.
@Injectable()
export class CommercialStateStore {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async read(key: OpportunityKey): Promise<{
    state: AvoraOpportunityCommercialStateEntity | null;
    changes: AvoraOpportunityCommercialChangeEntity[];
  }> {
    // One snapshot of both tables: a state beside another version's evidence
    // would be a state that never was.
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => ({
      state: await manager.findOneBy(AvoraOpportunityCommercialStateEntity, key),
      changes: await manager.findBy(AvoraOpportunityCommercialChangeEntity, key),
    }));
  }

  // One conditional update decides who gets it: of any number of claims at
  // once the database lets one through, and the others see its holder.
  async claim(key: OpportunityKey, subject: string): Promise<ClaimResult> {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
      const result = await this.dataSource.transaction(async (manager) => {
        await ensureState(manager, key);

        const { affected } = await manager
          .createQueryBuilder()
          .update(AvoraOpportunityCommercialStateEntity)
          .set({ claimedBySubject: subject, claimedAt: () => 'now()', ...nextVersion })
          .where(key)
          .andWhere('"claimedBySubject" IS NULL')
          .execute();
        const state = await manager.findOneByOrFail(AvoraOpportunityCommercialStateEntity, key);

        if (affected === 1) {
          await this.recordOwnership(manager, state, 'claim', subject);
        }

        const claim = readClaim(state);

        return isDefined(claim)
          ? {
              isHeldByCaller: claim.subject === subject,
              claim,
              messagesInFlight: await this.messagesInFlight(manager, key),
            }
          : undefined;
      });

      if (isDefined(result)) {
        return result;
      }
      // Released between the update and the read: free again.
    }

    throw new Error('The claim kept changing hands');
  }

  async release(
    key: OpportunityKey,
    { subject, heldBy }: { subject: string; heldBy: string },
  ): Promise<ReleaseResult> {
    return this.dataSource.transaction(async (manager) => {
      const { affected } = await manager
        .createQueryBuilder()
        .update(AvoraOpportunityCommercialStateEntity)
        .set({ claimedBySubject: null, claimedAt: null, ...nextVersion })
        .where(key)
        .andWhere('"claimedBySubject" = :heldBy', { heldBy })
        .execute();
      const state = await manager.findOneBy(AvoraOpportunityCommercialStateEntity, key);

      if (affected === 1 && isDefined(state)) {
        await this.recordOwnership(manager, state, 'release', subject);

        return { isReleased: true };
      }

      const claim = isDefined(state) ? readClaim(state) : undefined;

      return isDefined(claim) ? { isReleased: false, claim } : { isReleased: true };
    });
  }

  // In one transaction under the opportunity's row lock: the version rises once
  // for all that is new, and not at all for what was recorded before.
  async record(
    key: OpportunityKey,
    changes: readonly CommercialChange[],
    expectedVersion?: number,
  ): Promise<ChangeOutcome[]> {
    if (changes.length === 0) {
      return [];
    }

    return this.dataSource.transaction(async (manager) => {
      const state = await lockState(manager, key);
      const version = Number(state.version);
      const now = new Date();
      const outcomes: ChangeOutcome[] = [];

      for (const change of changes) {
        // A sender's clock may run ahead. What it stamped later than now would
        // beat whatever a person decides until then.
        const occurredAt = change.occurredAt > now ? now : change.occurredAt;

        outcomes.push(await this.recordOne(manager, key, { ...change, occurredAt }, version + 1));
      }

      if (!outcomes.some(({ status }) => status === 'recorded')) {
        return outcomes;
      }

      // After the duplicates: a correction sent again still finds itself done.
      if (isDefined(expectedVersion) && expectedVersion !== version) {
        throw new VersionConflictError(version);
      }

      const history = await manager.findBy(AvoraOpportunityCommercialChangeEntity, key);

      await manager.update(AvoraOpportunityCommercialStateEntity, key, {
        ...projectCommercialState(history),
        ...nextVersion,
      });

      return outcomes;
    });
  }

  // For good: what arrives later finds that it was erased.
  async erase(key: OpportunityKey): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .insert()
        .into(AvoraErasedOpportunityEntity)
        .values({ ...key })
        .orIgnore()
        .updateEntity(false)
        .execute();
      await manager.delete(AvoraOpportunityCommercialStateEntity, key);
    });
  }

  async isErased(key: OpportunityKey): Promise<boolean> {
    return this.dataSource.manager.existsBy(AvoraErasedOpportunityEntity, key);
  }

  async workspaceIds(): Promise<string[]> {
    const rows: { workspaceId: string }[] = await this.dataSource.query(
      `SELECT "workspaceId" FROM "core"."avoraOpportunityCommercialState"
       UNION SELECT "workspaceId" FROM "core"."avoraSalesExperiment"
       UNION SELECT "workspaceId" FROM "core"."avoraErasedOpportunity"`,
    );

    return rows.map(({ workspaceId }) => workspaceId);
  }

  async eraseWorkspace(workspaceId: string): Promise<void> {
    await eraseWorkspace(this.dataSource, workspaceId);
  }

  // Old enough that its record should be there, or erased once already. In the
  // order of their ids, those after the last one seen.
  async findOverdue(
    workspaceId: string,
    { createdBefore, after, limit }: { createdBefore: Date; after: string; limit: number },
  ): Promise<string[]> {
    const rows: { opportunityId: string }[] = await this.dataSource.query(
      `SELECT state."opportunityId"
         FROM "core"."avoraOpportunityCommercialState" state
         LEFT JOIN "core"."avoraErasedOpportunity" erased
           ON erased."workspaceId" = state."workspaceId"
          AND erased."opportunityId" = state."opportunityId"
        WHERE state."workspaceId" = $1 AND state."opportunityId" > $2
          AND (state."createdAt" < $3 OR erased."opportunityId" IS NOT NULL)
        ORDER BY state."opportunityId" LIMIT $4`,
      [workspaceId, after, createdBefore, limit],
    );

    return rows.map(({ opportunityId }) => opportunityId);
  }

  private async messagesInFlight(
    manager: EntityManager,
    key: OpportunityKey,
  ): Promise<MessageInFlight[]> {
    const decisions = await manager.findBy(AvoraSalesDecisionEntity, {
      ...key,
      action: In(['SEND', 'SUBSTITUTE']),
      expiresAt: MoreThan(new Date()),
    });
    const settled = await manager.findBy(AvoraSalesDecisionOutcomeEntity, {
      decisionId: In(decisions.map(({ id }) => id)),
    });

    return decisions
      .filter(({ id }) => !settled.some(({ decisionId }) => decisionId === id))
      .map(({ id, kind, expiresAt }) => ({ decisionId: id, kind, expiresAt }));
  }

  private async recordOne(
    manager: EntityManager,
    key: OpportunityKey,
    change: CommercialChange,
    resultingVersion: number,
  ): Promise<ChangeOutcome> {
    const where = { workspaceId: key.workspaceId, idempotencyKey: change.idempotencyKey };
    const existing = await manager.findOneBy(AvoraOpportunityCommercialChangeEntity, where);

    if (!isDefined(existing)) {
      if (!(await this.maySupersede(manager, key, change))) {
        return { id: null, status: 'unknown_supersedes' };
      }

      const id = changeId(key.workspaceId, change.idempotencyKey);

      await this.insertChange(manager, { ...key, ...change, id }, resultingVersion);

      const written = await manager.findOneBy(AvoraOpportunityCommercialChangeEntity, where);

      // Another opportunity's transaction may have taken the key meanwhile.
      return written?.opportunityId === key.opportunityId
        ? { id, status: 'recorded' }
        : { id: null, status: 'conflict' };
    }

    return isSameChange(existing, key.opportunityId, change)
      ? { id: existing.id, status: 'duplicate' }
      : { id: null, status: 'conflict' };
  }

  // Within one opportunity; and a service never takes back what a person said.
  private async maySupersede(
    manager: EntityManager,
    key: OpportunityKey,
    { supersedesId, actor }: CommercialChange,
  ): Promise<boolean> {
    if (supersedesId === null) {
      return true;
    }

    const target = await manager.findOneBy(AvoraOpportunityCommercialChangeEntity, {
      ...key,
      id: supersedesId,
    });

    return (
      isDefined(target) &&
      (isObservationTool(target.kind) ||
        (actor.startsWith('human:') && RETRACTABLE_KINDS.includes(target.kind)))
    );
  }

  private async recordOwnership(
    manager: EntityManager,
    { workspaceId, opportunityId, version }: AvoraOpportunityCommercialStateEntity,
    kind: 'claim' | 'release',
    subject: string,
  ): Promise<void> {
    const id = randomUUID();

    await this.insertChange(
      manager,
      {
        ...withoutSource,
        workspaceId,
        opportunityId,
        id,
        idempotencyKey: `${kind}:${id}`,
        kind,
        code: null,
        until: null,
        untilReason: null,
        taskRef: null,
        actor: `human:${subject}`,
        occurredAt: new Date(),
        supersedesId: null,
      },
      Number(version),
    );
  }

  private async insertChange(
    manager: EntityManager,
    change: CommercialChange & OpportunityKey & { id: string },
    resultingVersion: number,
  ): Promise<void> {
    await manager
      .createQueryBuilder()
      .insert()
      .into(AvoraOpportunityCommercialChangeEntity)
      .values({ ...change, resultingVersion: String(resultingVersion) })
      .orIgnore()
      .updateEntity(false)
      .execute();
  }
}
