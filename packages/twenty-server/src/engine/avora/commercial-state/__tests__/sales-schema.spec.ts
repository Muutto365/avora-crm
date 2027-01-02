import { randomUUID } from 'crypto';

import {
  createTestDatabase,
  describeWithDatabase,
  migrate,
  type TestDatabase,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-database-for-spec';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const RESTRICT_VIOLATION = '23001';

describeWithDatabase('sales experiment and decision schema', () => {
  let database: TestDatabase;

  const insert = async (table: string, row: Record<string, unknown>): Promise<void> => {
    const columns = Object.keys(row);

    await database.dataSource.query(
      `INSERT INTO "core"."${table}" (${columns.map((column) => `"${column}"`).join(', ')})
       VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
      Object.values(row),
    );
  };

  const experiment = (workspaceId: string = randomUUID()) => ({
    workspaceId,
    key: 'scout',
    version: 1,
    messageKind: 'scout_sms',
    controlProbability: '0.5',
    variants: ['price', 'open_point'],
    policyVersion: 'v1',
  });

  const addOpportunity = async (workspaceId: string = randomUUID()) => {
    const key = { workspaceId, opportunityId: randomUUID() };

    await insert('avoraOpportunityCommercialState', key);

    return key;
  };

  const assignment = (key: { workspaceId: string; opportunityId: string }) => ({
    ...key,
    id: randomUUID(),
    experimentKey: 'scout',
    experimentVersion: 1,
    arm: 'treatment',
    variant: 'price',
    probability: 0.25,
    occurredAt: '2027-01-02T10:00:00Z',
  });

  const decision = (key: { workspaceId: string; opportunityId: string }) => ({
    ...key,
    id: randomUUID(),
    idempotencyKey: randomUUID(),
    kind: 'scout_sms',
    action: 'SEND',
    reason: 'eligible',
    policyVersion: 'v1',
    stateVersion: 0,
    digest: 'a'.repeat(64),
    actor: 'system:sender',
    occurredAt: '2027-01-02T10:00:00Z',
    expiresAt: '2027-01-02T10:02:00Z',
  });

  beforeAll(async () => {
    jest.useRealTimers();
    database = await createTestDatabase();
    await migrate(database.dataSource);
  }, 60_000);

  afterAll(async () => {
    await database?.drop();
  }, 60_000);

  it('makes an experiment that enrols nobody until somebody says so', async () => {
    const row = experiment();

    await insert('avoraSalesExperiment', row);

    const [{ enrolling }] = await database.dataSource.query(
      `SELECT "enrolling" FROM "core"."avoraSalesExperiment" WHERE "workspaceId" = $1`,
      [row.workspaceId],
    );

    expect(enrolling).toBe(false);
  });

  it.each([
    ['no control group', { controlProbability: '0' }],
    ['nobody but the control group', { controlProbability: '1' }],
    ['no variant', { variants: [] }],
    ['words for a variant', { variants: ['too expensive?'] }],
    ['an unknown kind of message', { messageKind: 'letter' }],
  ])('refuses an experiment with %s', async (_, overrides) => {
    await expect(
      insert('avoraSalesExperiment', { ...experiment(), ...overrides }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it.each([
    ['the share of the control group', '"controlProbability" = 0.2'],
    ['the variants', `"variants" = '{price}'`],
    ['the order of the variants', `"variants" = '{open_point,price}'`],
    ['the kind of message', `"messageKind" = 'lead_followup_email'`],
    ['the version', '"version" = 2'],
  ])('refuses to change %s of a version, and takes another version beside it', async (_, set) => {
    const row = experiment();
    const change = (assignments: string) =>
      database.dataSource.query(
        `UPDATE "core"."avoraSalesExperiment" SET ${assignments} WHERE "workspaceId" = $1`,
        [row.workspaceId],
      );

    await insert('avoraSalesExperiment', row);
    await expect(change(set)).rejects.toMatchObject({ code: RESTRICT_VIOLATION });
    await expect(change(`"enrolling" = true, ${set}`)).rejects.toMatchObject({
      code: RESTRICT_VIOLATION,
    });
    await change('"enrolling" = true');
    await insert('avoraSalesExperiment', { ...row, version: 2, controlProbability: '0.2' });
  });

  it('keeps every version of an experiment about one kind of message', async () => {
    const row = experiment();
    const email = { ...row, version: 2, messageKind: 'lead_followup_email' };

    await insert('avoraSalesExperiment', row);
    await expect(insert('avoraSalesExperiment', email)).rejects.toMatchObject({
      code: RESTRICT_VIOLATION,
    });
    await insert('avoraSalesExperiment', { ...email, version: 1, key: 'another_email' });
    await insert('avoraSalesExperiment', { ...email, workspaceId: experiment().workspaceId });
  });

  it('deletes no version, except with its whole workspace', async () => {
    const row = experiment();
    const other = experiment();
    const remove = (workspaceId: string, erased?: string) =>
      database.dataSource.transaction(async (manager) => {
        if (erased !== undefined) {
          await manager.query(`SELECT set_config('avora.erased_workspace', $1, true)`, [erased]);
        }

        await manager.query(
          `DELETE FROM "core"."avoraSalesExperiment" WHERE "workspaceId" = $1`,
          [workspaceId],
        );
      });

    await insert('avoraSalesExperiment', row);
    await insert('avoraSalesExperiment', other);
    await expect(remove(row.workspaceId)).rejects.toMatchObject({ code: RESTRICT_VIOLATION });
    await remove(row.workspaceId, row.workspaceId);
    await expect(remove(other.workspaceId, row.workspaceId)).rejects.toMatchObject({
      code: RESTRICT_VIOLATION,
    });
    await expect(remove(other.workspaceId)).rejects.toMatchObject({ code: RESTRICT_VIOLATION });
  });

  it.each([
    ['a phone number', 'message/358401234567'],
    ['words', 'message/liian-kallis'],
    ['another thing', `lead/${randomUUID()}`],
  ])('takes no message reference that names %s', async (_, resource) => {
    const sent = decision(await addOpportunity());

    await insert('avoraSalesDecision', sent);
    await expect(
      insert('avoraSalesDecisionOutcome', {
        decisionId: sent.id,
        status: 'sent',
        messageRef: `kyyhky:${TENANT}:${resource}`,
        occurredAt: '2027-01-02T10:01:00Z',
      }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it('puts an opportunity in one group of an experiment, whatever its version', async () => {
    const key = await addOpportunity();

    await insert('avoraSalesExperiment', experiment(key.workspaceId));
    await insert('avoraSalesExperiment', { ...experiment(key.workspaceId), version: 2 });
    await insert('avoraSalesAssignment', assignment(key));
    await expect(
      insert('avoraSalesAssignment', { ...assignment(key), experimentVersion: 2 }),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
    await expect(
      insert('avoraSalesAssignment', {
        ...assignment(await addOpportunity(key.workspaceId)),
        arm: 'control',
      }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it('takes a decision once per key, and no words in it', async () => {
    const key = await addOpportunity();
    const first = decision(key);

    await insert('avoraSalesDecision', first);
    await expect(
      insert('avoraSalesDecision', { ...first, id: randomUUID() }),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });

    for (const overrides of [
      { action: 'DEFER' },
      { action: 'MAYBE' },
      { reason: 'Asked us to wait' },
      { digest: 'x' },
      { notBefore: '2027-01-02T10:00:00Z' },
    ]) {
      await expect(
        insert('avoraSalesDecision', { ...decision(key), ...overrides }),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    }
  });

  it('erases all of it with the opportunity', async () => {
    const key = await addOpportunity();
    const other = await addOpportunity(key.workspaceId);
    const sent = decision(key);

    await insert('avoraSalesExperiment', experiment(key.workspaceId));
    await insert('avoraSalesAssignment', assignment(key));
    await insert('avoraSalesAssignment', assignment(other));
    await insert('avoraSalesDecision', sent);
    await insert('avoraSalesDecisionOutcome', {
      decisionId: sent.id,
      status: 'sent',
      messageRef: `kyyhky:${TENANT}:message/${randomUUID()}`,
      occurredAt: '2027-01-02T10:01:00Z',
    });
    await database.dataSource.query(
      `DELETE FROM "core"."avoraOpportunityCommercialState" WHERE "opportunityId" = $1`,
      [key.opportunityId],
    );

    const rows = async (table: string, column: string, value: string) =>
      database.dataSource.query(`SELECT * FROM "core"."${table}" WHERE "${column}" = $1`, [value]);

    expect(await rows('avoraSalesDecision', 'id', sent.id)).toEqual([]);
    expect(await rows('avoraSalesDecisionOutcome', 'decisionId', sent.id)).toEqual([]);
    expect(await rows('avoraSalesAssignment', 'workspaceId', key.workspaceId)).toMatchObject([
      { opportunityId: other.opportunityId, arm: 'treatment' },
    ]);
  });
});
