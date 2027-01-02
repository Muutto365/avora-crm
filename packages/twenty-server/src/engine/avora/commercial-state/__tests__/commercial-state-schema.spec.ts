import { randomUUID } from 'crypto';

import {
  createTestDatabase,
  describeWithDatabase,
  migrate,
  type TestDatabase,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-database-for-spec';

const STATE = '"core"."avoraOpportunityCommercialState"';
const CHANGE = '"core"."avoraOpportunityCommercialChange"';
const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';

describeWithDatabase('commercial state schema', () => {
  let database: TestDatabase;

  const insert = async (table: string, row: Record<string, unknown>): Promise<void> => {
    const columns = Object.keys(row);

    await database.dataSource.query(
      `INSERT INTO ${table} (${columns.map((column) => `"${column}"`).join(', ')})
       VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
      Object.values(row),
    );
  };

  const addState = async (row: Record<string, unknown> = {}) => {
    const key = { workspaceId: randomUUID(), opportunityId: randomUUID() };

    await insert(STATE, { ...key, ...row });

    return { ...key, ...row };
  };

  const observation = (key: { workspaceId: string; opportunityId: string }) => ({
    ...key,
    id: randomUUID(),
    idempotencyKey: randomUUID(),
    resultingVersion: 1,
    kind: 'record_objection',
    code: 'price',
    actor: 'system:keycloak/extractor',
    occurredAt: '2027-01-02T10:00:00Z',
    sourceRef: `kyyhky:${TENANT}:message/${randomUUID()}`,
    spanStart: 0,
    spanEnd: 5,
    revision: 'r1',
  });

  beforeAll(async () => {
    jest.useRealTimers();
    database = await createTestDatabase();
    await migrate(database.dataSource);
  }, 60_000);

  afterAll(async () => {
    await database?.drop();
  }, 60_000);

  it('applies again without an error', async () => {
    await expect(migrate(database.dataSource)).resolves.toBeUndefined();
  });

  it('starts with nothing known: no default is ever a yes', async () => {
    const { opportunityId } = await addState();
    const [row] = await database.dataSource.query(
      `SELECT * FROM ${STATE} WHERE "opportunityId" = $1`,
      [opportunityId],
    );

    expect(row).toMatchObject({
      version: '0',
      intent: 'unknown',
      resolution: 'unanswered',
      resolutionUntil: null,
      contactRestrictions: [],
      needsPerson: false,
      replyUnsettled: false,
      promiseTaskRef: null,
      claimedBySubject: null,
      claimedAt: null,
    });
  });

  it('holds more than one restriction at once', async () => {
    await expect(
      addState({ contactRestrictions: ['no_calls', 'no_automated'] }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['an unknown intent', { intent: 'maybe' }],
    ['an unknown resolution', { resolution: 'done' }],
    ['an unknown restriction', { contactRestrictions: ['no_calls', 'mornings'] }],
    ['a restriction that is none', { contactRestrictions: [null] }],
    ['a reason without a date', { resolutionUntilReason: 'keys' }],
    ['a holder without a time', { claimedBySubject: 'subject-1' }],
    ['a time without a holder', { claimedAt: '2027-01-02T10:00:00Z' }],
    ['a promise that is not a reference', { promiseTaskRef: 'call on Monday' }],
    ['a negative version', { version: -1 }],
  ])('refuses a state with %s', async (_, row) => {
    await expect(addState(row)).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it.each([
    ['words in the code', { code: 'hinta oli korkea' }],
    ['a word for the code', { code: 'liian_kallis' }],
    ['the code of another kind', { code: 'keys' }],
    ['no code', { code: null }],
    ['a code where there is none', { kind: 'record_competitor' }],
    ['a state that no observation makes', { kind: 'record_outcome', code: 'unanswered' }],
    ['an intent that no observation makes', { kind: 'record_intent', code: 'unknown' }],
    ['words in the revision', { revision: 'too expensive' }],
    ['words in the source', { sourceRef: 'the customer said so' }],
    ['a phone number as the source', { sourceRef: `kyyhky:${TENANT}:message/358401234567` }],
    ['words as the source', { sourceRef: `kyyhky:${TENANT}:message/liian-kallis-en-halua` }],
    ['an unknown kind', { kind: 'record_mood' }],
    ['no source', { sourceRef: null }],
    ['no revision', { revision: null }],
    ['no span', { spanStart: null, spanEnd: null }],
    ['an empty span', { spanStart: 5, spanEnd: 5 }],
    ['half a span', { spanEnd: null }],
    ['an actor of no kind', { actor: 'somebody' }],
  ])('refuses an observation with %s', async (_, overrides) => {
    const key = await addState();

    await expect(
      insert(CHANGE, { ...observation(key), ...overrides }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it('takes an idempotency key once per workspace', async () => {
    const key = await addState();
    const first = observation(key);

    await insert(CHANGE, first);
    await expect(
      insert(CHANGE, { ...first, id: randomUUID() }),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });

    const elsewhere = await addState();

    await expect(
      insert(CHANGE, { ...first, ...elsewhere, id: randomUUID() }),
    ).resolves.toBeUndefined();
  });

  it('supersedes within one opportunity only', async () => {
    const key = await addState();
    const first = observation(key);

    await insert(CHANGE, first);

    for (const elsewhere of [
      await addState(),
      await addState({ workspaceId: key.workspaceId }),
    ]) {
      await expect(
        insert(CHANGE, { ...observation(elsewhere), supersedesId: first.id }),
      ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    }
  });

  it('keeps no history without its state, and none after it', async () => {
    await expect(
      insert(CHANGE, observation({ workspaceId: randomUUID(), opportunityId: randomUUID() })),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    const key = await addState();
    const first = observation(key);

    await insert(CHANGE, first);
    await insert(CHANGE, { ...observation(key), supersedesId: first.id });
    await database.dataSource.query(`DELETE FROM ${STATE} WHERE "workspaceId" = $1`, [
      key.workspaceId,
    ]);

    expect(
      await database.dataSource.query(`SELECT "id" FROM ${CHANGE} WHERE "workspaceId" = $1`, [
        key.workspaceId,
      ]),
    ).toEqual([]);
  });

  it('goes down and up again', async () => {
    await migrate(database.dataSource, 'down');

    const tables = await database.dataSource.query(
      `SELECT "table_name" FROM information_schema.tables WHERE "table_schema" = 'core'`,
    );

    expect(tables).toEqual([]);
    await migrate(database.dataSource);
  });
});
