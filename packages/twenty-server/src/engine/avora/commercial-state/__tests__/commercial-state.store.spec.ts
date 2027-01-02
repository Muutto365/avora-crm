import { randomUUID } from 'crypto';

import {
  createTestDatabase,
  describeWithDatabase,
  migrate,
  type TestDatabase,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-database-for-spec';
import {
  decided,
  observed,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import { AvoraErasedOpportunityEntity } from 'src/engine/avora/commercial-state/avora-erased-opportunity.entity';
import { AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import {
  CommercialStateStore,
  eraseWorkspace,
  type OpportunityKey,
  VersionConflictError,
} from 'src/engine/avora/commercial-state/commercial-state.store';
import { AvoraSalesDecisionOutcomeEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision-outcome.entity';
import { AvoraSalesDecisionEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision.entity';
import { AvoraSalesExperimentEntity } from 'src/engine/avora/sales-decisions/avora-sales-experiment.entity';

const CLAIMERS = Array.from({ length: 12 }, (_, index) => `person-${index}`);

describeWithDatabase('CommercialStateStore on Postgres', () => {
  let database: TestDatabase;
  let store: CommercialStateStore;
  // A new one for each test: a message is one message per workspace.
  let workspaceId: string;
  const newKey = (): OpportunityKey => ({ workspaceId, opportunityId: randomUUID() });

  const stateOf = async (key: OpportunityKey) => {
    const { state } = await store.read(key);

    return state === null ? null : { ...state, version: Number(state.version) };
  };

  const waitingForLock = async (): Promise<number> => {
    const [{ count }] = await database.dataSource.query(
      `SELECT count(*)::int AS count FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );

    return count;
  };

  // Every call is in flight, and stopped at the row, before the first may go
  // on: without this, they could simply run one after another.
  const allAtOnce = async <TResult>(
    key: OpportunityKey,
    calls: readonly (() => Promise<TResult>)[],
  ): Promise<TResult[]> => {
    const holder = database.dataSource.createQueryRunner();

    await holder.startTransaction();
    await holder.query(
      `SELECT 1 FROM "core"."avoraOpportunityCommercialState"
       WHERE "workspaceId" = $1 AND "opportunityId" = $2 FOR UPDATE`,
      [key.workspaceId, key.opportunityId],
    );

    const results = Promise.all(calls.map((call) => call()));

    try {
      for (let attempt = 0; (await waitingForLock()) < calls.length; attempt++) {
        if (attempt > 200) {
          throw new Error('The calls never met at the row');
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await holder.commitTransaction();
      await holder.release();
    }

    return results;
  };

  beforeAll(async () => {
    jest.useRealTimers();
    database = await createTestDatabase([
      AvoraSalesExperimentEntity,
      AvoraErasedOpportunityEntity,
      AvoraOpportunityCommercialChangeEntity,
      AvoraOpportunityCommercialStateEntity,
      AvoraSalesDecisionEntity,
      AvoraSalesDecisionOutcomeEntity,
    ]);
    await migrate(database.dataSource);
    store = new CommercialStateStore(database.dataSource);
  }, 60_000);

  beforeEach(() => {
    jest.useRealTimers();
    workspaceId = randomUUID();
  });

  afterAll(async () => {
    await database?.drop();
  }, 60_000);

  describe('claim', () => {
    it('lets exactly one of many claims at the same moment through', async () => {
      const key = newKey();

      await store.record(key, [observed('record_intent', 'interested', '09:00')]);

      const results = await allAtOnce(
        key,
        CLAIMERS.map((subject) => () => store.claim(key, subject)),
      );
      const winners = results.filter(({ isHeldByCaller }) => isHeldByCaller);

      expect(winners).toHaveLength(1);

      // Every loser is told who has it.
      const holder = winners[0].claim;

      expect(results.map(({ claim }) => claim)).toEqual(results.map(() => holder));
      expect(await stateOf(key)).toMatchObject({
        version: 2,
        claimedBySubject: holder.subject,
        claimedAt: holder.claimedAt,
      });

      const claims = (await store.read(key)).changes.filter(({ kind }) => kind === 'claim');

      expect(claims.map(({ actor }) => actor)).toEqual([`human:${holder.subject}`]);
    }, 30_000);

    it('lets one through also where nothing was known before', async () => {
      const key = newKey();
      const results = await Promise.all(CLAIMERS.map((subject) => store.claim(key, subject)));

      expect(results.filter(({ isHeldByCaller }) => isHeldByCaller)).toHaveLength(1);
      expect(await stateOf(key)).toMatchObject({ version: 1 });
    }, 30_000);

    it('changes nothing when the holder claims again', async () => {
      const key = newKey();
      const first = await store.claim(key, 'person-1');

      expect(await store.claim(key, 'person-1')).toEqual(first);
      expect(await stateOf(key)).toMatchObject({ version: 1 });
    });
  });

  describe('release', () => {
    it('raises the version, so that what was decided meanwhile is decided again', async () => {
      const key = newKey();

      await store.claim(key, 'person-1');
      expect(await store.release(key, { subject: 'person-1', heldBy: 'person-1' })).toEqual({
        isReleased: true,
      });
      expect(await stateOf(key)).toMatchObject({
        version: 2,
        claimedBySubject: null,
        claimedAt: null,
      });
      expect(await store.claim(key, 'person-2')).toMatchObject({ isHeldByCaller: true });
    });

    it('leaves a claim that is somebody else’s, unless its holder is named', async () => {
      const key = newKey();

      await store.claim(key, 'person-1');
      expect(await store.release(key, { subject: 'person-2', heldBy: 'person-2' })).toMatchObject({
        isReleased: false,
        claim: { subject: 'person-1' },
      });
      expect(await stateOf(key)).toMatchObject({ version: 1, claimedBySubject: 'person-1' });

      expect(await store.release(key, { subject: 'person-2', heldBy: 'person-1' })).toEqual({
        isReleased: true,
      });

      const { changes } = await store.read(key);

      expect(changes.find(({ kind }) => kind === 'release')?.actor).toBe('human:person-2');
    });

    it('is done already where nobody holds it', async () => {
      const key = newKey();

      expect(await store.release(key, { subject: 'person-1', heldBy: 'person-1' })).toEqual({
        isReleased: true,
      });
      expect(await stateOf(key)).toBeNull();
    });
  });

  describe('record', () => {
    it('records a delivery once, however often and however many at a time', async () => {
      const key = newKey();
      const delivery = [
        observed('record_outcome', 'resolved_no_reminder', '09:00'),
        observed('record_objection', 'price', '09:00'),
      ];

      await store.record(key, delivery);

      const before = await store.read(key);
      const again = await allAtOnce(
        key,
        Array.from({ length: 6 }, () => () => store.record(key, delivery)),
      );

      expect(again.flat().map(({ status }) => status)).toEqual(
        Array.from({ length: 12 }, () => 'duplicate'),
      );
      expect(await store.read(key)).toEqual(before);
      expect(await stateOf(key)).toMatchObject({ version: 1, resolution: 'resolved_no_reminder' });
    }, 30_000);

    it('loses none of the different observations that arrive at the same moment', async () => {
      const key = newKey();
      const hours = ['10', '11', '12', '13', '14', '15'];

      await store.record(key, [observed('record_intent', 'interested', '09:00')]);
      await allAtOnce(
        key,
        hours.map(
          (hour) => () =>
            store.record(key, [
              observed('record_intent', hour === '15' ? 'undecided' : 'comparing', `${hour}:00`),
            ]),
        ),
      );

      const { changes } = await store.read(key);

      expect(await stateOf(key)).toMatchObject({ version: 7, intent: 'undecided' });
      expect(changes.map(({ resultingVersion }) => Number(resultingVersion)).sort()).toEqual([
        1, 2, 3, 4, 5, 6, 7,
      ]);
    }, 30_000);

    it('keeps the first meaning of a phrase that comes back with another', async () => {
      const key = newKey();

      await store.record(key, [observed('record_objection', 'price', '09:00')]);
      expect(await store.record(key, [observed('record_objection', 'trust', '09:00')])).toEqual([
        { id: null, status: 'conflict' },
      ]);
      expect(await stateOf(key)).toMatchObject({ version: 1 });
    });

    it('keeps two moves of one number apart: a message belongs to one of them', async () => {
      const [first, second] = [newKey(), newKey()];
      const message = observed('record_outcome', 'declined', '09:00', {
        idempotencyKey: 'observation:shared-number',
      });

      await store.record(first, [message]);
      expect(await store.record(second, [message])).toEqual([{ id: null, status: 'conflict' }]);
      expect(await stateOf(first)).toMatchObject({ version: 1, resolution: 'declined' });
      expect(await stateOf(second)).toMatchObject({ version: 0, resolution: 'unanswered' });

      await store.claim(first, 'person-1');
      expect(await stateOf(second)).toMatchObject({ version: 0, claimedBySubject: null });
    });

    it('does not let a late event undo a newer decision, but records it', async () => {
      const key = newKey();

      await store.record(key, [decided('set_resolution', 'awaiting_us', '12:00')]);
      expect(
        await store.record(key, [observed('record_outcome', 'declined', '11:00')]),
      ).toMatchObject([{ status: 'recorded' }]);
      expect(await stateOf(key)).toMatchObject({ version: 2, resolution: 'awaiting_us' });
    });

    it('leaves a claim alone', async () => {
      const key = newKey();

      await store.claim(key, 'person-1');
      await store.record(key, [observed('record_outcome', 'declined', '09:00')]);
      expect(await stateOf(key)).toMatchObject({ version: 2, claimedBySubject: 'person-1' });
    });
  });

  describe('corrections', () => {
    it('holds against what a clock that runs ahead had stamped later', async () => {
      const key = newKey();
      const ahead = new Date(Date.now() + 4 * 60 * 1000);

      await store.record(key, [
        observed('record_outcome', 'declined', '09:00', { occurredAt: ahead }),
      ]);
      await store.record(key, [
        decided('set_resolution', 'awaiting_us', '10:00', { occurredAt: new Date() }),
      ]);
      expect(await stateOf(key)).toMatchObject({ resolution: 'awaiting_us' });

      const { changes } = await store.read(key);

      expect(changes.every(({ occurredAt }) => occurredAt < ahead)).toBe(true);
    });

    it('refuses one made against an older version, whole', async () => {
      const key = newKey();

      await store.record(key, [observed('record_outcome', 'declined', '09:00')]);
      await store.record(key, [observed('record_intent', 'undecided', '10:00')]);

      const correction = decided('set_resolution', 'awaiting_us', '11:00');

      await expect(store.record(key, [correction], 1)).rejects.toMatchObject({ version: 2 });
      await expect(store.record(key, [correction], 1)).rejects.toBeInstanceOf(VersionConflictError);
      expect((await store.read(key)).changes).toHaveLength(2);
      expect(await stateOf(key)).toMatchObject({ version: 2, resolution: 'declined' });

      expect(await store.record(key, [correction], 2)).toMatchObject([{ status: 'recorded' }]);
      // The answer was lost and it is sent again: done, not in conflict.
      expect(await store.record(key, [correction], 2)).toMatchObject([{ status: 'duplicate' }]);
      expect(await stateOf(key)).toMatchObject({ version: 3, resolution: 'awaiting_us' });
    });

    it('takes one of two made at once, and loses nothing of the other', async () => {
      const key = newKey();
      const noCalls = decided('add_contact_restriction', 'no_calls', '11:00');
      const noAutomated = decided('add_contact_restriction', 'no_automated', '11:00');

      await store.record(key, [observed('record_contact_preference', 'sms_only', '09:00')]);

      const results = await allAtOnce(
        key,
        [noCalls, noAutomated].map((correction) => () =>
          store.record(key, [correction], 1).catch((error: unknown) => error),
        ),
      );
      const refused = results.findIndex((result) => result instanceof VersionConflictError);

      expect(results.filter((result) => result instanceof VersionConflictError)).toHaveLength(1);
      expect(results[refused]).toMatchObject({ version: 2 });

      // Made again by somebody who has seen what the first one did.
      await store.record(key, [[noCalls, noAutomated][refused]], 2);
      expect(await stateOf(key)).toMatchObject({
        version: 3,
        contactRestrictions: ['no_calls', 'sms_only', 'no_automated'],
      });
    });

    it('supersedes within its own opportunity only, and never a person by a service', async () => {
      const [key, other] = [newKey(), newKey()];
      const [{ id: elsewhere }] = await store.record(other, [
        observed('record_outcome', 'declined', '08:00'),
      ]);
      const [{ id: decision }] = await store.record(key, [
        decided('set_resolution', 'awaiting_us', '08:30'),
      ]);

      for (const supersedesId of [elsewhere, decision, randomUUID()]) {
        expect(
          await store.record(key, [
            observed('record_outcome', 'declined', '09:00', { supersedesId }),
          ]),
        ).toEqual([{ id: null, status: 'unknown_supersedes' }]);
      }

      expect(
        await store.record(key, [decided('retract', null, '09:00', { supersedesId: decision })]),
      ).toMatchObject([{ status: 'recorded' }]);
      expect(await stateOf(key)).toMatchObject({ resolution: 'unanswered' });

      const [{ id: restriction }] = await store.record(key, [
        decided('add_contact_restriction', 'no_calls', '10:00'),
      ]);

      await store.record(key, [decided('retract', null, '10:30', { supersedesId: restriction })]);
      expect(await stateOf(key)).toMatchObject({ contactRestrictions: [] });
    });
  });

  it('erases an opportunity’s state with its history, and no other’s', async () => {
    const [key, other] = [newKey(), newKey()];

    await store.record(key, [observed('record_outcome', 'declined', '07:00')]);
    await store.record(other, [observed('record_outcome', 'declined', '07:30')]);
    await store.erase(key);

    expect(await store.read(key)).toEqual({ state: null, changes: [] });
    expect((await store.read(other)).changes).toHaveLength(1);

    const erased = await database.dataSource.getRepository(AvoraErasedOpportunityEntity).find();

    expect(erased).toMatchObject([key]);
    await expect(store.erase(key)).resolves.toBeUndefined();
  });

  it('erases all of a workspace, and nothing of another', async () => {
    const [key, erased] = [newKey(), newKey()];
    const other = { workspaceId: randomUUID(), opportunityId: randomUUID() };

    await store.record(key, [observed('record_outcome', 'declined', '07:00')]);
    await store.record(other, [observed('record_outcome', 'declined', '07:00')]);
    await store.erase(erased);
    await eraseWorkspace(database.dataSource, workspaceId);

    expect(await store.read(key)).toEqual({ state: null, changes: [] });
    expect((await store.read(other)).changes).toHaveLength(1);
    expect(
      await database.dataSource.getRepository(AvoraErasedOpportunityEntity).findBy({ workspaceId }),
    ).toEqual([]);
  });
});
