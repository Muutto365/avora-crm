import { randomUUID } from 'crypto';

import { type QueryRunner } from 'typeorm';

import {
  createTestDatabase,
  describeWithDatabase,
  migrate,
  type TestDatabase,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-database-for-spec';
import {
  observed,
  TENANT,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import {
  opportunityIdForLead,
  parseLeadReference,
} from 'src/engine/avora/booking-events/booking-event.util';
import { AvoraErasedOpportunityEntity } from 'src/engine/avora/commercial-state/avora-erased-opportunity.entity';
import { AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import { type LiveFields } from 'src/engine/avora/commercial-state/commercial-state-snapshot.util';
import { type CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import {
  CommercialStateStore,
  eraseWorkspace,
  type OpportunityKey,
} from 'src/engine/avora/commercial-state/commercial-state.store';
import { drawAssignment } from 'src/engine/avora/sales-decisions/assignment.util';
import { AvoraSalesAssignmentEntity } from 'src/engine/avora/sales-decisions/avora-sales-assignment.entity';
import { AvoraSalesDecisionOutcomeEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision-outcome.entity';
import { AvoraSalesDecisionEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision.entity';
import { AvoraSalesExperimentEntity } from 'src/engine/avora/sales-decisions/avora-sales-experiment.entity';
import { DISPATCH_POLICY_VERSION } from 'src/engine/avora/sales-decisions/dispatch-policy.util';
import { type MessageEvent } from 'src/engine/avora/sales-decisions/message-event.util';
import { SalesMessagesService } from 'src/engine/avora/sales-decisions/sales-messages.service';
import { type MessageKind } from 'src/engine/avora/sales-decisions/sales.types';
import { type DecisionRequest } from 'src/engine/avora/sales-decisions/sales-request.util';
import { SalesStore } from 'src/engine/avora/sales-decisions/sales.store';

const CALLS = 12;
const HEAD_START_MILLISECONDS = 1000;
const OPEN: LiveFields = {
  stage: 'PRICE_SEEN',
  ownerId: null,
  isDeleted: false,
  doNotContact: false,
  isPartnerRequest: false,
};
const CONTEXT = {
  tenantId: TENANT,
  actor: 'system:keycloak/sender',
  live: OPEN,
  isSendingEnabled: true,
};
const MESSAGE_REF = `kyyhky:${TENANT}:message/0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f`;

describeWithDatabase('SalesStore on Postgres', () => {
  let database: TestDatabase;
  let store: SalesStore;
  let states: CommercialStateStore;
  let workspaceId: string;
  const newKey = (): OpportunityKey => ({ workspaceId, opportunityId: randomUUID() });

  const request = (
    key: OpportunityKey,
    overrides: Partial<DecisionRequest> = {},
  ): DecisionRequest => ({
    opportunityId: key.opportunityId,
    kind: 'lead_followup_email',
    idempotencyKey: randomUUID(),
    policyVersion: DISPATCH_POLICY_VERSION,
    occurredAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  });
  const decide = (key: OpportunityKey, overrides: Partial<DecisionRequest> = {}) =>
    store.decide(key, request(key, overrides), CONTEXT);

  const define = async (
    isEnrolling = true,
    controlProbability = '0.2',
    { key = 'scout_question', messageKind = 'scout_sms' }: { key?: string; messageKind?: MessageKind } = {},
  ) => {
    const version = await store.defineExperiment({
      workspaceId,
      key,
      messageKind,
      controlProbability,
      variants: ['price', 'open_point'],
      policyVersion: 'routing.v1',
    });

    if (isEnrolling) {
      await store.setEnrolling({ workspaceId, key, version }, true);
    }

    return version;
  };
  const ask = (opportunityId: string, experimentKey = 'scout_question') =>
    store.assign(workspaceId, { opportunityId, experimentKey, occurredAt: new Date() });
  const assign = async (opportunityId: string, experimentKey?: string) => {
    const assignment = await ask(opportunityId, experimentKey);

    return typeof assignment === 'string' ? undefined : assignment;
  };
  // A sale of its own that the draw put in this group.
  const inGroup = async (arm: 'control' | 'treatment', experimentKey?: string) => {
    for (;;) {
      const key = newKey();

      if ((await assign(key.opportunityId, experimentKey))?.arm === arm) {
        return key;
      }
    }
  };
  const count = async (entity: typeof AvoraSalesAssignmentEntity | typeof AvoraSalesDecisionEntity) =>
    database.dataSource.getRepository(entity).countBy({ workspaceId });

  // `start` is called while another transaction holds the row with a change
  // not yet committed, and has time to go wrong before it is.
  const whileHeld = async <TResult>(
    key: OpportunityKey,
    change: (holder: QueryRunner) => Promise<unknown>,
    start: () => Promise<TResult>,
  ): Promise<TResult> => {
    const holder = database.dataSource.createQueryRunner();

    await holder.startTransaction();
    await holder.query(
      `SELECT 1 FROM "core"."avoraOpportunityCommercialState"
       WHERE "workspaceId" = $1 AND "opportunityId" = $2 FOR UPDATE`,
      [key.workspaceId, key.opportunityId],
    );
    await change(holder);

    const result = start();

    await Promise.race([
      result.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, HEAD_START_MILLISECONDS)),
    ]);
    await holder.commitTransaction();
    await holder.release();

    return result;
  };

  beforeAll(async () => {
    jest.useRealTimers();
    database = await createTestDatabase([
      AvoraErasedOpportunityEntity,
      AvoraOpportunityCommercialChangeEntity,
      AvoraOpportunityCommercialStateEntity,
      AvoraSalesAssignmentEntity,
      AvoraSalesDecisionEntity,
      AvoraSalesDecisionOutcomeEntity,
      AvoraSalesExperimentEntity,
    ]);
    await migrate(database.dataSource);
    store = new SalesStore(database.dataSource);
    states = new CommercialStateStore(database.dataSource);
  }, 60_000);

  beforeEach(() => {
    jest.useRealTimers();
    workspaceId = randomUUID();
  });

  afterAll(async () => {
    await database?.drop();
  }, 60_000);

  describe('a decision and a claim at the same moment', () => {
    it('does not send to a customer whose claim came first', async () => {
      const key = newKey();

      await states.record(key, [observed('record_intent', 'interested', '09:00')]);

      const decision = await whileHeld(
        key,
        (holder) =>
          holder.query(
            `UPDATE "core"."avoraOpportunityCommercialState"
             SET "claimedBySubject" = 'person-1', "claimedAt" = now(), "version" = "version" + 1
             WHERE "workspaceId" = $1 AND "opportunityId" = $2`,
            [key.workspaceId, key.opportunityId],
          ),
        () => decide(key),
      );

      expect(decision).toMatchObject({
        action: 'SUPPRESS',
        reason: 'human_claimed',
        stateVersion: '2',
      });
    }, 30_000);

    it('tells the person of a message that was approved first', async () => {
      const key = newKey();

      await states.record(key, [observed('record_intent', 'interested', '09:00')]);

      const id = randomUUID();
      const { isHeldByCaller, messagesInFlight } = await whileHeld(
        key,
        (holder) =>
          holder.query(
            `INSERT INTO "core"."avoraSalesDecision" ("id", "workspaceId", "opportunityId",
               "idempotencyKey", "kind", "action", "reason", "policyVersion", "stateVersion",
               "digest", "actor", "occurredAt", "expiresAt")
             VALUES ($1, $2, $3, 'first', 'scout_sms', 'SEND', 'eligible', 'v1', 1, $4,
               'system:keycloak/sender', now(), now() + interval '2 minutes')`,
            [id, key.workspaceId, key.opportunityId, 'a'.repeat(64)],
          ),
        () => states.claim(key, 'person-1'),
      );

      expect(isHeldByCaller).toBe(true);
      expect(messagesInFlight).toMatchObject([{ decisionId: id, kind: 'scout_sms' }]);
    }, 30_000);

    it('makes a claim wait for a decision that is being made', async () => {
      const [key, other] = [newKey(), newKey()];
      const idempotencyKey = randomUUID();

      await states.record(key, [observed('record_intent', 'interested', '09:00')]);
      await states.record(other, [observed('record_intent', 'interested', '09:00')]);

      // The decision has judged, and stands at a key another holds: it is
      // neither written nor given up.
      const holder = database.dataSource.createQueryRunner();
      const pause = () =>
        new Promise((resolve) => setTimeout(resolve, HEAD_START_MILLISECONDS));

      await holder.startTransaction();
      await holder.query(
        `INSERT INTO "core"."avoraSalesDecision" ("id", "workspaceId", "opportunityId",
           "idempotencyKey", "kind", "action", "reason", "policyVersion", "stateVersion",
           "digest", "actor", "occurredAt", "expiresAt")
         VALUES ($1, $2, $3, $4, 'scout_sms', 'SEND', 'eligible', 'v1', 1, $5,
           'system:keycloak/sender', now(), now() + interval '2 minutes')`,
        [randomUUID(), workspaceId, other.opportunityId, idempotencyKey, 'a'.repeat(64)],
      );

      const deciding = decide(key, { idempotencyKey });

      await pause();

      const claiming = states.claim(key, 'person-1');

      await pause();
      await holder.rollbackTransaction();
      await holder.release();

      const [decision, claim] = await Promise.all([deciding, claiming]);

      expect(decision).toMatchObject({ action: 'SEND' });
      expect(claim.messagesInFlight).toMatchObject([{ decisionId: decision.id }]);
    }, 30_000);

    it('never leaves a message that neither of them knows of', async () => {
      const outcomes = new Set<string>();

      for (let round = 0; round < 40; round++) {
        const key = newKey();

        // A new row would make them wait for each other by itself.
        await states.record(key, [observed('record_intent', 'interested', '09:00')]);

        const [decision, claim] = await Promise.all([decide(key), states.claim(key, 'person-1')]);

        outcomes.add(decision.action);
        expect(claim.messagesInFlight.map(({ decisionId }) => decisionId)).toEqual(
          decision.action === 'SEND' ? [decision.id] : [],
        );
      }

      expect([...outcomes].every((action) => ['SEND', 'SUPPRESS'].includes(action))).toBe(true);
    }, 60_000);
  });

  describe('decide', () => {
    it('answers the same to the same key, and never sends twice', async () => {
      const key = newKey();
      const same = request(key);
      const answers = await Promise.all(
        Array.from({ length: CALLS }, () => store.decide(key, same, CONTEXT)),
      );

      expect(new Set(answers.map(({ id }) => id)).size).toBe(1);
      expect(answers[0].action).toBe('SEND');
      expect(await count(AvoraSalesDecisionEntity)).toBe(1);

      // Whatever has changed since.
      await states.claim(key, 'person-1');
      expect(await store.decide(key, same, CONTEXT)).toEqual(answers[0]);
      expect(await decide(key)).toMatchObject({ action: 'SUPPRESS', reason: 'human_claimed' });
    }, 30_000);

    it('approves one of many asked under different keys at once', async () => {
      const key = newKey();

      await states.record(key, [observed('record_intent', 'interested', '09:00')]);

      const answers = await Promise.all(Array.from({ length: CALLS }, () => decide(key)));

      expect(answers.filter(({ action }) => action === 'SEND')).toHaveLength(1);
      expect(
        answers
          .filter(({ action }) => action !== 'SEND')
          .every(({ reason }) => reason === 'state_unavailable'),
      ).toBe(true);
    }, 30_000);

    it('approves for two minutes, and never beyond what the sender can use', async () => {
      const before = Date.now();
      const { expiresAt } = await decide(newKey());

      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 2 * 60 * 1000);
      expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 2 * 60 * 1000);

      const soon = new Date(Date.now() + 30 * 1000);

      expect((await decide(newKey(), { expiresAt: soon })).expiresAt).toEqual(soon);
    });

    it('never treats the control group of one experiment in another', async () => {
      const other = { key: 'scout_second' };

      await define(true, '0.5');

      const key = await inGroup('treatment');

      await define(true, '0.5', other);

      // Drawn for both, as when the two began to enrol in the other order.
      while ((await assign(key.opportunityId, other.key))?.arm !== 'control') {
        const next = await inGroup('treatment');

        key.opportunityId = next.opportunityId;
      }

      // The newest of the two is not the one that counts.
      await database.dataSource.query(
        `UPDATE "core"."avoraSalesAssignment" SET "assignedAt" = "assignedAt" + interval '1 hour'
         WHERE "opportunityId" = $1 AND "arm" = 'treatment'`,
        [key.opportunityId],
      );
      await expect(decide(key, { kind: 'scout_sms' })).rejects.toMatchObject({
        message: 'not_in_treatment',
      });

      // Over: nothing is compared with that group any more.
      await store.setEnrolling({ workspaceId, key: other.key, version: 1 }, false);
      await expect(decide(key, { kind: 'scout_sms' })).resolves.toMatchObject({ action: 'SEND' });
    }, 30_000);

    it('takes a key for one question only', async () => {
      const key = newKey();
      const { idempotencyKey } = await decide(key);

      await expect(decide(newKey(), { idempotencyKey })).rejects.toMatchObject({ status: 409 });
      await expect(decide(key, { idempotencyKey, kind: 'scout_sms' })).rejects.toMatchObject({
        status: 409,
      });
    });

    it('approves nothing while sending is off, and writes down why', async () => {
      const key = newKey();

      expect(
        await store.decide(key, request(key), { ...CONTEXT, isSendingEnabled: false }),
      ).toMatchObject({ action: 'SUPPRESS', reason: 'kill_switch' });
      expect((await store.log(key)).decisions).toHaveLength(1);
    });

    it('keeps the email from an open lead whom a conversation resolved', async () => {
      const key = newKey();

      await states.record(key, [observed('record_outcome', 'resolved_no_reminder', '09:00')]);
      expect(await decide(key)).toMatchObject({ action: 'SUPPRESS', reason: 'resolved' });
    });

    it('asks a first question only of the treatment group', async () => {
      const unassigned = newKey();

      await expect(decide(unassigned, { kind: 'scout_sms' })).rejects.toMatchObject({
        message: 'not_in_treatment',
      });

      await define(true, '0.5');

      const arms = new Set<string>();

      while (arms.size < 2) {
        const key = newKey();
        const assignment = await assign(key.opportunityId);
        const scout = decide(key, { kind: 'scout_sms' });

        arms.add(assignment?.arm ?? 'none');

        if (assignment?.arm === 'treatment') {
          await expect(scout).resolves.toMatchObject({
            action: 'SEND',
            templateVariant: assignment.variant,
          });
        } else {
          await expect(scout).rejects.toMatchObject({ message: 'not_in_treatment' });
        }
      }

      expect([...arms].sort()).toEqual(['control', 'treatment']);
    }, 30_000);
  });

  it('goes with its workspace, experiments included, and with no other', async () => {
    const other = { workspaceId: randomUUID(), opportunityId: randomUUID() };
    const experiments = database.dataSource.getRepository(AvoraSalesExperimentEntity);
    const erased = workspaceId;

    await define(true, '0.5');
    await inGroup('treatment');
    workspaceId = other.workspaceId;
    await define(true, '0.5');
    await decide(other);

    await eraseWorkspace(database.dataSource, erased);
    expect(await experiments.countBy({ workspaceId: erased })).toBe(0);
    expect(await experiments.countBy({ workspaceId })).toBe(1);
    expect(await count(AvoraSalesDecisionEntity)).toBe(1);
  }, 30_000);

  it('finds what is old or was erased once, and no more', async () => {
    const [old, fresh, back] = [newKey(), newKey(), newKey()];
    const overdue = (after = '00000000-0000-0000-0000-000000000000', limit = 10) =>
      states.findOverdue(workspaceId, {
        createdBefore: new Date(Date.now() - 60 * 60 * 1000),
        after,
        limit,
      });

    await states.erase(back);
    expect(await states.isErased(back)).toBe(true);
    expect(await states.isErased(old)).toBe(false);

    for (const key of [old, fresh, back]) {
      await states.record(key, [
        observed('record_intent', 'interested', '09:00', { idempotencyKey: randomUUID() }),
      ]);
    }

    await database.dataSource.query(
      `UPDATE "core"."avoraOpportunityCommercialState"
       SET "createdAt" = now() - interval '2 hours' WHERE "opportunityId" = $1`,
      [old.opportunityId],
    );

    const expected = [old.opportunityId, back.opportunityId].sort();

    expect(await overdue()).toEqual(expected);
    expect(await overdue(undefined, 1)).toEqual([expected[0]]);
    expect(await overdue(expected[0])).toEqual([expected[1]]);
    expect(await states.workspaceIds()).toContain(workspaceId);
  });

  describe('recordOutcome', () => {
    const outcome = (status: 'sent' | 'not_sent' | 'unknown') => ({
      status,
      messageRef: MESSAGE_REF,
      occurredAt: new Date(),
    });

    it('sends nothing more once a message went, and may send again after one that did not', async () => {
      const key = newKey();
      const first = await decide(key);

      expect(await store.recordOutcome(workspaceId, first.id, outcome('not_sent'))).toBe('recorded');

      const second = await decide(key);

      expect(second.action).toBe('SEND');
      expect(await store.recordOutcome(workspaceId, second.id, outcome('unknown'))).toBe('recorded');
      expect(await decide(key)).toMatchObject({ action: 'SUPPRESS', reason: 'state_unavailable' });
      expect(await store.recordOutcome(workspaceId, second.id, outcome('sent'))).toBe('recorded');
      expect(await store.recordOutcome(workspaceId, second.id, outcome('sent'))).toBe('duplicate');
      expect(await decide(key)).toMatchObject({ action: 'SUPPRESS', reason: 'resolved' });
      await expect(
        store.recordOutcome(workspaceId, second.id, outcome('not_sent')),
      ).rejects.toMatchObject({ message: 'outcome_conflict' });
    });

    it('knows no decision of another workspace, and no sending of what was refused', async () => {
      const key = newKey();
      const { id } = await decide(key);

      await expect(store.recordOutcome(randomUUID(), id, outcome('sent'))).rejects.toMatchObject({
        status: 404,
      });

      const claimed = newKey();

      await states.claim(claimed, 'person-1');
      await expect(
        store.recordOutcome(workspaceId, (await decide(claimed)).id, outcome('sent')),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  describe('assign', () => {
    it('writes nothing while nobody is enrolled', async () => {
      const { opportunityId } = newKey();

      expect(await ask(opportunityId)).toBe('not_enrolling');
      await define(false);
      expect(await ask(opportunityId)).toBe('not_enrolling');
      expect(await count(AvoraSalesAssignmentEntity)).toBe(0);
      expect((await states.read({ workspaceId, opportunityId })).state).toBeNull();
    });

    it('gives many first calls at once one assignment', async () => {
      await define();

      const { opportunityId } = newKey();
      const answers = await Promise.all(
        Array.from({ length: CALLS }, () => assign(opportunityId)),
      );

      expect(new Set(answers.map((assignment) => JSON.stringify(assignment))).size).toBe(1);
      expect(await count(AvoraSalesAssignmentEntity)).toBe(1);
    }, 30_000);

    it('stands through a reopening, another version and the end of enrolment', async () => {
      const version = await define();
      const key = newKey();
      const first = await assign(key.opportunityId);

      await states.record(key, [
        {
          ...observed('record_intent', 'interested', '10:00'),
          idempotencyKey: 'reopen:1',
          kind: 'reopen',
          code: null,
        },
      ]);
      await define();
      expect(await assign(key.opportunityId)).toEqual(first);
      await store.setEnrolling({ workspaceId, key: 'scout_question', version: version + 1 }, false);
      expect(await assign(key.opportunityId)).toEqual(first);
      expect(await assign(randomUUID())).toBeUndefined();
    });

    it('makes none for the control group of another experiment on that kind', async () => {
      await define(true, '0.5');
      await define(true, '0.5', { key: 'scout_second' });
      await define(true, '0.5', { key: 'email', messageKind: 'lead_followup_email' });

      const { opportunityId } = await inGroup('control');

      expect(await ask(opportunityId, 'scout_second')).toBe('control_elsewhere');
      expect(await assign(opportunityId, 'email')).toBeDefined();
      await store.setEnrolling({ workspaceId, key: 'scout_question', version: 1 }, false);
      expect(await assign(opportunityId, 'scout_second')).toBeDefined();
    }, 30_000);

    it('makes none once a message of that kind may have gone', async () => {
      await define(true, '0.5', { key: 'email', messageKind: 'lead_followup_email' });

      const key = newKey();
      const { id } = await decide(key);

      expect(await ask(key.opportunityId, 'email')).toBe('already_contacted');
      await store.recordOutcome(workspaceId, id, {
        status: 'not_sent',
        messageRef: null,
        occurredAt: new Date(),
      });
      await define(true, '0.5');
      expect(await assign(key.opportunityId)).toBeDefined();
      expect(await assign(key.opportunityId, 'email')).toBeDefined();
    });

    it('keeps an experiment about one kind of message', async () => {
      await define();
      await expect(
        define(true, '0.5', { messageKind: 'lead_followup_email' }),
      ).rejects.toThrow('one kind of message');
    });

    it('stores the share of treatment for a control unit too', async () => {
      const version = await define();
      const experiment = { key: 'scout_question', version, controlProbability: 0.2, variants: ['x'] };
      const control = Array.from({ length: 500 }, () => randomUUID()).find(
        (id) => drawAssignment(experiment, id).arm === 'control',
      );

      expect(await assign(control!)).toMatchObject({
        arm: 'control',
        probability: 0.8,
        variant: null,
      });
    });

    it('refuses to change a version, and uses a new one for those who come after', async () => {
      const version = await define();
      const earlier = randomUUID();
      const first = await assign(earlier);
      const experiments = database.dataSource.getRepository(AvoraSalesExperimentEntity);
      const where = { workspaceId, key: 'scout_question', version };

      for (const change of [
        { controlProbability: '0.5' },
        { variants: ['price'] },
        { policyVersion: 'routing.v2' },
      ]) {
        await expect(experiments.update(where, change)).rejects.toThrow('define a new one');
      }

      expect(await define(true, '0.5')).toBe(version + 1);
      expect(await assign(earlier)).toEqual(first);
      expect(await assign(randomUUID())).toMatchObject({
        experimentVersion: version + 1,
        probability: 0.5,
      });
      expect(await experiments.findOneBy(where)).toMatchObject({ controlProbability: '0.2000' });
    });
  });

  describe('the answers to our messages', () => {
    const LEAD = `booking:${TENANT}:lead/moving/5e0d2c1b-3a49-4f68-8b7c-6d5e4f3a2b1c`;
    let messages: SalesMessagesService;
    let key: OpportunityKey;
    const message = (name: 'received' | 'opted_out', isPossibleOptOut = false): MessageEvent => {
      const messageId = randomUUID();

      return {
        id: randomUUID(),
        tenantId: TENANT,
        messageId,
        messageRef: `messages:${TENANT}:message/${messageId}`,
        occurredAt: new Date(),
        lead: parseLeadReference(LEAD)!,
        ...(name === 'received' ? { name, isPossibleOptOut } : { name }),
      };
    };
    const changes = () =>
      database.dataSource.manager.countBy(AvoraOpportunityCommercialChangeEntity, key);

    beforeEach(() => {
      key = { workspaceId, opportunityId: opportunityIdForLead(LEAD) };
      messages = new SalesMessagesService(
        {
          recordOfLead: (...args: Parameters<CommercialStateStore['record']>) =>
            states.record(...args),
        } as unknown as CommercialStateService,
        store,
      );
    });

    it('stop the email that would have gone to an open lead', async () => {
      const { id, action } = await decide(key);

      expect(action).toBe('SEND');
      await store.recordOutcome(workspaceId, id, {
        status: 'not_sent',
        messageRef: null,
        occurredAt: new Date(),
      });
      await messages.receive(workspaceId, message('received'));
      await states.record(key, [
        observed('record_outcome', 'awaiting_customer', '23:00', { occurredAt: new Date() }),
      ]);
      expect(await decide(key)).toMatchObject({ action: 'SUPPRESS', reason: 'awaiting_us' });

      await states.record(key, [
        {
          ...observed('record_intent', 'interested', '23:30'),
          idempotencyKey: 'correction:1',
          kind: 'set_resolution',
          code: 'awaiting_customer',
          actor: 'human:person-1',
          occurredAt: new Date(),
        },
      ]);
      expect(await decide(key)).toMatchObject({ action: 'SEND' });
    });

    it('are one change however often they are brought', async () => {
      const received = message('received');

      await Promise.all(
        Array.from({ length: CALLS }, () =>
          messages.receive(workspaceId, { ...received, id: randomUUID() }),
        ),
      );
      expect(await changes()).toBe(1);
      expect(
        await database.dataSource.manager.findOneByOrFail(
          AvoraOpportunityCommercialChangeEntity,
          key,
        ),
      ).toMatchObject({ actor: 'system:crm', sourceRef: received.messageRef });
    });

    it('stop every automated message when one is an opt-out, or may be', async () => {
      await messages.receive(workspaceId, message('received', true));
      expect(await decide(key)).toMatchObject({
        action: 'SUPPRESS',
        reason: 'contact_restricted',
      });

      await messages.receive(workspaceId, message('opted_out'));
      await states.record(key, [observed('record_contact_preference', 'sms_only', '23:00')]);
      expect(await decide(key)).toMatchObject({ action: 'SUPPRESS', reason: 'opted_out' });
      expect(
        await database.dataSource.manager.findOneByOrFail(
          AvoraOpportunityCommercialStateEntity,
          key,
        ),
      ).toMatchObject({
        contactRestrictions: ['sms_only', 'no_automated'],
        needsPerson: true,
      });
    });

    // The continued lead's events name the first lead, and so this row.
    it('hold with the group and the claim through a changed date', async () => {
      await define();

      const first = await assign(key.opportunityId);

      await messages.receive(workspaceId, message('opted_out'));
      await states.claim(key, 'person-1');
      await states.record(key, [
        {
          ...observed('record_intent', 'interested', '10:00'),
          idempotencyKey: 'reopen:1',
          kind: 'reopen',
          code: null,
        },
      ]);

      expect(await assign(key.opportunityId)).toEqual(first);
      expect(
        await database.dataSource.manager.findOneByOrFail(
          AvoraOpportunityCommercialStateEntity,
          key,
        ),
      ).toMatchObject({ claimedBySubject: 'person-1', contactRestrictions: ['no_automated'] });
    });

    it('pause every sale one may be of, and change nothing else of them', async () => {
      const OTHER = LEAD.replace('5e0d2c1b', '6f1e3d2c');
      const other = { workspaceId, opportunityId: opportunityIdForLead(OTHER) };
      const messageId = randomUUID();
      const ambiguous = (): MessageEvent => ({
        id: randomUUID(),
        tenantId: TENANT,
        messageId,
        messageRef: `messages:${TENANT}:message/${messageId}`,
        occurredAt: new Date(),
        name: 'ambiguous',
        candidates: [parseLeadReference(LEAD)!, parseLeadReference(OTHER)!],
      });
      const stateOf = async (candidate: OpportunityKey) => (await states.read(candidate)).state;

      // The CRM knows the first of them, and has nothing yet of the other.
      await states.record(key, [observed('record_outcome', 'awaiting_customer', '00:01')]);
      expect(await stateOf(other)).toBeNull();

      await Promise.all(
        Array.from({ length: CALLS }, () => messages.receive(workspaceId, ambiguous())),
      );

      expect(await stateOf(key)).toMatchObject({
        version: '2',
        needsPerson: true,
        resolution: 'awaiting_customer',
        contactRestrictions: [],
      });
      expect(await stateOf(other)).toMatchObject({
        version: '1',
        needsPerson: true,
        resolution: 'unanswered',
        contactRestrictions: [],
      });

      for (const candidate of [key, other]) {
        expect(await decide(candidate)).toMatchObject({
          action: 'SUPPRESS',
          reason: 'contact_restricted',
        });
      }

      await states.record(other, [
        {
          ...observed('record_intent', 'interested', '23:30'),
          idempotencyKey: 'correction:1',
          kind: 'remove_contact_restriction',
          code: 'no_automated',
          actor: 'human:person-1',
        },
      ]);
      expect(await decide(other)).toMatchObject({ action: 'SEND' });
      expect(await stateOf(key)).toMatchObject({ needsPerson: true });
    });

    it('show when a message we sent arrived', async () => {
      const decision = await decide(key);

      await store.recordOutcome(workspaceId, decision.id, {
        status: 'sent',
        messageRef: MESSAGE_REF,
        occurredAt: new Date(),
      });
      const delivered: MessageEvent = {
        id: randomUUID(),
        tenantId: TENANT,
        messageId: randomUUID(),
        messageRef: MESSAGE_REF,
        occurredAt: new Date(),
        name: 'delivered',
        lead: undefined,
      };

      await messages.receive(randomUUID(), delivered);
      await expect(deliveredAt(decision.id)).resolves.toBeNull();
      await messages.receive(workspaceId, delivered);
      await expect(deliveredAt(decision.id)).resolves.toEqual(delivered.occurredAt);
    });

    it('take an arrival for the sending its sender was not sure of', async () => {
      const { id } = await decide(key);
      const delivered = arrival();

      await store.recordOutcome(workspaceId, id, {
        status: 'unknown',
        messageRef: MESSAGE_REF,
        occurredAt: new Date(),
      });
      await messages.receive(workspaceId, delivered);
      expect(
        await database.dataSource.manager.findOneByOrFail(AvoraSalesDecisionOutcomeEntity, {
          decisionId: id,
        }),
      ).toMatchObject({ status: 'sent', deliveredAt: delivered.occurredAt });
    });

    it('ask for an arrival again while the sending may still be reported', async () => {
      await define(true, '0.0001');
      await assign(key.opportunityId);

      const { id } = await decide(key, { kind: 'scout_sms' });

      await expect(messages.receive(workspaceId, arrival())).rejects.toThrow('reported');
      // Of a sale nobody can name, there is nothing to wait for.
      await messages.receive(workspaceId, { ...arrival(), lead: undefined } as MessageEvent);
      await store.recordOutcome(workspaceId, id, {
        status: 'sent',
        messageRef: MESSAGE_REF,
        occurredAt: new Date(),
      });
      await messages.receive(workspaceId, arrival());
      await expect(deliveredAt(id)).resolves.not.toBeNull();
    });

    const arrival = (): MessageEvent => ({
      id: randomUUID(),
      tenantId: TENANT,
      messageId: randomUUID(),
      messageRef: MESSAGE_REF,
      occurredAt: new Date(),
      name: 'delivered',
      lead: parseLeadReference(LEAD),
    });

    const deliveredAt = async (decisionId: string) =>
      (
        await database.dataSource.manager.findOneByOrFail(AvoraSalesDecisionOutcomeEntity, {
          decisionId,
        })
      ).deliveredAt;
  });
});
