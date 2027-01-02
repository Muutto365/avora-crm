import {
  MESSAGE_ID,
  SHA256,
  SOURCE,
  TENANT,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import {
  InvalidRequestError,
  parseCorrection,
  parseObservations,
  parsePromise,
  parseRelease,
} from 'src/engine/avora/commercial-state/commercial-state-request.util';

const NOW = Date.parse('2027-01-02T12:00:00Z');
const CALLER = { tenantId: TENANT, client: 'extractor', now: NOW };
const PERSON = { tenantId: TENANT, subject: 'person-1', now: NOW };
const TASK = `kajo:${TENANT}:task/TEH-12`;

const observation = (overrides: Record<string, unknown> = {}) => ({
  observation_id: MESSAGE_ID,
  tool: 'record_objection',
  params: { category: 'price' },
  source_ref: SOURCE,
  source_sha256: SHA256,
  turn: 0,
  start: 3,
  end: 20,
  ...overrides,
});

const body = (
  entry: Record<string, unknown> = observation(),
  overrides: Record<string, unknown> = {},
) => ({
  schema_version: 1,
  revision: 'schema-1+prompt-2+model-3',
  occurred_at: '2027-01-02T11:00:00Z',
  observations: [entry],
  ...overrides,
});

describe('parseObservations', () => {
  it('reads an observation as codes, a reference and offsets', () => {
    expect(parseObservations(body(), CALLER)).toEqual([
      {
        observationId: MESSAGE_ID,
        change: {
          idempotencyKey: expect.stringMatching(/^observation:[0-9a-f]{64}$/),
          kind: 'record_objection',
          code: 'price',
          until: null,
          untilReason: null,
          taskRef: null,
          actor: 'system:keycloak/extractor',
          occurredAt: new Date('2027-01-02T11:00:00Z'),
          sourceRef: SOURCE,
          sourceTurn: 0,
          spanStart: 3,
          spanEnd: 20,
          revision: 'schema-1+prompt-2+model-3',
          supersedesId: null,
        },
      },
    ]);
  });

  it.each([
    ['record_intent', { intent: 'comparing' }, 'comparing'],
    ['record_blocker', { kind: 'keys' }, 'keys'],
    ['record_contact_preference', { preference: 'call_me' }, 'call_me'],
    ['record_requested_time', { until: '2027-02-01', until_reason: 'date' }, null],
    ['record_competitor', undefined, null],
    ['record_outcome', { resolution: 'declined' }, 'declined'],
  ])('reads %s', (tool, params, code) => {
    expect(parseObservations(body(observation({ tool, params })), CALLER)[0].change).toMatchObject({
      kind: tool,
      code,
    });
  });

  it('records nothing when the model abstained', () => {
    expect(parseObservations(body({ tool: 'abstain' }), CALLER)).toEqual([
      { observationId: null, change: undefined },
    ]);
  });

  it('takes the hash of a source and keeps nothing of it', () => {
    const [{ change }] = parseObservations(body(), CALLER);

    expect(JSON.stringify(change)).not.toContain(SHA256);
    expect(parseObservations(body(observation({ source_sha256: undefined })), CALLER)).toEqual(
      parseObservations(body(), CALLER),
    );
    expect(() => parseObservations(body(observation({ source_sha256: 'x' })), CALLER)).toThrow(
      'source_sha256',
    );
  });

  it('makes a key of the source, the revision, the tool and the span', () => {
    const key = (entry: Record<string, unknown>, overrides?: Record<string, unknown>) =>
      parseObservations(body(entry, overrides), CALLER)[0].change?.idempotencyKey;
    const first = key(observation());

    expect(
      key(observation({ observation_id: null, turn: 4, params: { category: 'trust' } })),
    ).toBe(first);

    const others = [
      key(observation({ source_ref: `${SOURCE.slice(0, -1)}0` })),
      key(observation({ tool: 'record_competitor', params: {} })),
      key(observation({ start: 4 })),
      key(observation({ end: 21 })),
      key(observation(), { revision: 'r2' }),
    ];

    expect(new Set([first, ...others]).size).toBe(6);
  });

  it.each([
    ['the phrase itself', observation({ phrase: 'hinta oli korkea' })],
    ['a phrase among the parameters', observation({ params: { category: 'price', evidence: 'x' } })],
    ['a value that is not in the set', observation({ params: { category: 'hinta oli korkea' } })],
    ['another tool’s parameter', observation({ params: { kind: 'keys' } })],
    ['no parameter', observation({ params: {} })],
    ['an unknown tool', observation({ tool: 'set_stage' })],
    ['a person’s tool', observation({ tool: 'set_intent', params: { intent: 'interested' } })],
    ['another tenant’s source', observation({ source_ref: SOURCE.replace('1d2c', '2d2c') })],
    ['a source that is not a reference', observation({ source_ref: 'message 1' })],
    ['a telephone number as the source', observation({ source_ref: `kyyhky:${TENANT}:message/358401234567` })],
    ['words as the source', observation({ source_ref: `kyyhky:${TENANT}:message/liian-kallis-en-halua` })],
    ['an intent that says nothing', observation({ tool: 'record_intent', params: { intent: 'unknown' } })],
    ['a resolution that says nothing', observation({ tool: 'record_outcome', params: { resolution: 'unanswered' } })],
    ['an empty span', observation({ start: 20 })],
    ['a negative offset', observation({ start: -1 })],
    ['an offset that is not whole', observation({ end: 20.5 })],
    ['a day that does not exist', observation({ tool: 'record_outcome', params: { resolution: 'declined', until: '2027-02-31' } })],
    ['a reason without a date', observation({ tool: 'record_outcome', params: { resolution: 'declined', until_reason: 'keys' } })],
  ])('refuses %s', (_, entry) => {
    expect(() => parseObservations(body(entry), CALLER)).toThrow(InvalidRequestError);
  });

  it.each([
    ['another schema', { schema_version: 2 }],
    ['a time in the future, which would win until it came', { occurred_at: '2027-01-02T12:06:00Z' }],
    ['a time without a zone', { occurred_at: '2027-01-02T11:00:00' }],
    ['a revision in words', { revision: 'the new prompt' }],
    ['the hash of the source as the revision', { revision: SHA256 }],
    ['a list that is not one', { observations: {} }],
    ['too many at once', { observations: Array.from({ length: 51 }, () => observation()) }],
    ['a key it does not know', { transcript: 'x' }],
  ])('refuses %s', (_, overrides) => {
    expect(() => parseObservations(body(observation(), overrides), CALLER)).toThrow(
      InvalidRequestError,
    );
  });

  it('never repeats a refused value', () => {
    try {
      parseObservations(body(observation({ 'hinta oli korkea': 1 })), CALLER);
      throw new Error('not refused');
    } catch (error) {
      expect((error as Error).message).toBe('observation has a key that is not known');
    }
  });
});

describe('parseCorrection', () => {
  const correction = (overrides: Record<string, unknown> = {}) => ({
    idempotency_key: MESSAGE_ID,
    expected_version: 3,
    ...overrides,
  });

  it('holds from now, in the person’s name', () => {
    expect(
      parseCorrection(
        correction({ set: { axis: 'resolution', value: 'awaiting_us', until: '2027-02-01' } }),
        PERSON,
      ),
    ).toMatchObject({
      expectedVersion: 3,
      change: {
        idempotencyKey: `correction:${MESSAGE_ID}`,
        kind: 'set_resolution',
        code: 'awaiting_us',
        until: '2027-02-01',
        actor: 'human:person-1',
        occurredAt: new Date(NOW),
      },
    });
  });

  it.each([
    [{ axis: 'intent', value: 'undecided' }, { kind: 'set_intent', code: 'undecided' }],
    [{ axis: 'intent', value: 'unknown' }, { kind: 'set_intent', code: 'unknown' }],
    [
      { axis: 'contact_restriction', op: 'add', value: 'no_calls' },
      { kind: 'add_contact_restriction', code: 'no_calls' },
    ],
    [
      { axis: 'contact_restriction', op: 'remove', value: 'no_automated' },
      { kind: 'remove_contact_restriction', code: 'no_automated' },
    ],
    [{ axis: 'promise', value: TASK }, { kind: 'set_promise', taskRef: TASK }],
    [{ axis: 'promise', value: null }, { kind: 'set_promise', taskRef: null }],
  ])('reads %p', (set, change) => {
    expect(parseCorrection(correction({ set }), PERSON).change).toMatchObject(change);
  });

  it('only takes an observation back when it sets nothing', () => {
    expect(parseCorrection(correction({ supersedes_id: MESSAGE_ID }), PERSON).change).toMatchObject({
      kind: 'retract',
      supersedesId: MESSAGE_ID,
    });
  });

  it.each([
    ['nothing to correct', {}],
    ['no version', { expected_version: undefined, supersedes_id: MESSAGE_ID }],
    ['an axis that is not the person’s to set here', { set: { axis: 'stage', value: 'LOST' } }],
    ['a date on an axis that has none', { set: { axis: 'intent', value: 'undecided', until: '2027-02-01' } }],
    ['a restriction without what to do with it', { set: { axis: 'contact_restriction', value: 'no_calls' } }],
    ['the removal of every restriction', { set: { axis: 'contact_restriction', op: 'remove', value: 'none' } }],
    ['a list of restrictions', { set: { axis: 'contact_restriction', op: 'add', value: ['no_calls'] } }],
    ['something added to what holds one value', { set: { axis: 'intent', op: 'add', value: 'undecided' } }],
    ['a note', { set: { axis: 'intent', value: 'undecided', note: 'x' } }],
    ['another tenant’s task', { set: { axis: 'promise', value: TASK.replace('1d2c', '2d2c') } }],
  ])('refuses %s', (_, overrides) => {
    expect(() => parseCorrection(correction(overrides), PERSON)).toThrow(InvalidRequestError);
  });
});

describe('parsePromise', () => {
  it('takes the reference of a task, or none', () => {
    const request = { idempotency_key: MESSAGE_ID, occurred_at: '2027-01-02T11:00:00Z' };

    expect(parsePromise({ ...request, task_ref: TASK }, CALLER)).toMatchObject({
      kind: 'set_promise',
      taskRef: TASK,
      actor: 'system:keycloak/extractor',
    });
    expect(parsePromise({ ...request, task_ref: null }, CALLER).taskRef).toBeNull();
    expect(() => parsePromise(request, CALLER)).toThrow(InvalidRequestError);
    expect(() => parsePromise({ ...request, task_ref: 'call Monday' }, CALLER)).toThrow(
      InvalidRequestError,
    );
  });
});

describe('parseRelease', () => {
  it('is the caller’s own claim unless they name its holder', () => {
    expect(parseRelease(undefined, 'person-1')).toBe('person-1');
    expect(parseRelease({}, 'person-1')).toBe('person-1');
    expect(parseRelease({ held_by: 'person-2' }, 'person-1')).toBe('person-2');
    expect(() => parseRelease({ force: true }, 'person-1')).toThrow(InvalidRequestError);
  });
});
