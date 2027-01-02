import { createHash } from 'crypto';

import { isDefined } from 'twenty-shared/utils';

import { isCalendarDate } from 'src/engine/avora/booking-events/booking-view.client';
import {
  COMMERCIAL_INTENTS,
  COMMERCIAL_RESOLUTIONS,
  type CommercialChange,
  CONTACT_RESTRICTIONS,
  type ObservationTool,
  isObservationTool,
  UNTIL_REASONS,
  type UntilReason,
  withoutSource,
} from 'src/engine/avora/commercial-state/commercial-state.types';
import { isUuid } from 'src/engine/avora/identity/oidc-bearer.config';

// Every reader here refuses what it does not know, by name: an unknown key is
// where a customer's words would otherwise slip in. A reason names the field,
// never its value.
export class InvalidRequestError extends Error {}

export const MAXIMUM_OBSERVATIONS = 50;

const FUTURE_TOLERANCE_MILLISECONDS = 5 * 60 * 1000;
const MAXIMUM_OFFSET = 10_000_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_PATTERN = /^[A-Za-z0-9._:+/-]{1,200}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const REFERENCE_PATTERN =
  /^[a-z][a-z0-9-]{0,62}:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[a-z][a-z0-9_]{0,62}\/[A-Za-z0-9._/-]{1,200}$/;
// Words and telephone numbers would pass for an id of any other form.
const UUID_RESOURCE_PATTERN =
  /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// As every service of the platform names a caller known by its client id.
export const serviceActor = (client: string): string => `system:keycloak/${client}`;

type JsonRecord = Record<string, unknown>;

const refuse = (field: string): never => {
  throw new InvalidRequestError(field);
};

export const readRecord = (value: unknown, field: string, keys: readonly string[]): JsonRecord => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refuse(field);
  }

  const unknownKey = Object.keys(value).find((key) => !keys.includes(key));

  return isDefined(unknownKey) ? refuse(`${field} has a key that is not known`) : (value as JsonRecord);
};

export const readOneOf = <TValue extends string>(
  value: unknown,
  options: readonly TValue[],
  field: string,
): TValue => options.find((option) => option === value) ?? refuse(field);

const readUuid = (value: unknown, field: string): string =>
  isUuid(value) ? value : refuse(field);

export const readPattern = (value: unknown, pattern: RegExp, field: string): string =>
  typeof value === 'string' && pattern.test(value) ? value : refuse(field);

// A reference into the caller's own tenant.
export const readReference = (value: unknown, tenantId: string, field: string): string => {
  const reference = readPattern(value, REFERENCE_PATTERN, field);

  return REFERENCE_PATTERN.exec(reference)?.[1] === tenantId ? reference : refuse(field);
};

export const readTimestamp = (value: unknown, field: string): Date => {
  const time = Date.parse(readPattern(value, TIMESTAMP_PATTERN, field));

  return Number.isNaN(time) ? refuse(field) : new Date(time);
};

// Newest wins, so a time in the future would win for as long as it is ahead.
export const readOccurredAt = (value: unknown, now: number): Date => {
  const time = readTimestamp(value, 'occurred_at');

  return time.getTime() > now + FUTURE_TOLERANCE_MILLISECONDS ? refuse('occurred_at') : time;
};

// Of something somebody wrote or said.
const readSourceReference = (value: unknown, tenantId: string): string =>
  readPattern(
    readReference(value, tenantId, 'source_ref'),
    UUID_RESOURCE_PATTERN,
    'source_ref',
  );

const readOffset = (value: unknown, field: string): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAXIMUM_OFFSET
    ? value
    : refuse(field);

const readUntil = (
  until: unknown,
  reason: unknown,
): { until: string | null; untilReason: UntilReason | null } => {
  if (!isDefined(until)) {
    return isDefined(reason) ? refuse('until_reason') : { until: null, untilReason: null };
  }

  return {
    until: isCalendarDate(until) ? until : refuse('until'),
    untilReason: isDefined(reason) ? readOneOf(reason, UNTIL_REASONS, 'until_reason') : null,
  };
};

const OBJECTION_CATEGORIES = ['price', 'timing', 'trust', 'scope', 'competitor', 'other'] as const;
const BLOCKER_KINDS = ['keys', 'date_uncertain', 'inventory', 'access', 'other'] as const;
const CONTACT_PREFERENCES = ['sms_only', 'no_calls', 'call_me', 'no_contact'] as const;

// "Unknown" and "unanswered" are where a state starts, and nothing a customer
// says: an extractor that learns nothing abstains.
const OBSERVABLE_INTENTS = COMMERCIAL_INTENTS.filter((intent) => intent !== 'unknown');
const OBSERVABLE_RESOLUTIONS = COMMERCIAL_RESOLUTIONS.filter(
  (resolution) => resolution !== 'unanswered',
);

// The one enumerated parameter of each tool, where it has one.
const TOOL_PARAMETER: Record<
  ObservationTool,
  { name: string; options: readonly string[]; hasUntil?: boolean } | { hasUntil: boolean }
> = {
  record_intent: { name: 'intent', options: OBSERVABLE_INTENTS },
  record_objection: { name: 'category', options: OBJECTION_CATEGORIES },
  record_blocker: { name: 'kind', options: BLOCKER_KINDS },
  record_contact_preference: { name: 'preference', options: CONTACT_PREFERENCES },
  record_requested_time: { hasUntil: true },
  record_competitor: { hasUntil: false },
  record_outcome: { name: 'resolution', options: OBSERVABLE_RESOLUTIONS, hasUntil: true },
};

const readParameters = (tool: ObservationTool, value: unknown) => {
  const parameter = TOOL_PARAMETER[tool];
  const parameters = readRecord(value ?? {}, 'params', [
    ...('name' in parameter ? [parameter.name] : []),
    ...(parameter.hasUntil === true ? ['until', 'until_reason'] : []),
  ]);

  return {
    code:
      'name' in parameter
        ? readOneOf(parameters[parameter.name], parameter.options, `params.${parameter.name}`)
        : null,
    ...readUntil(parameters.until, parameters.until_reason),
  };
};

// A phrase is one observation per tool and revision, whoever sends it again.
// The reference names a source that never changes, so it needs no hash.
export const observationKey = (
  identity: readonly [
    sourceRef: string,
    revision: string,
    tool: string,
    start: number,
    end: number,
  ],
): string => `observation:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;

export type ParsedObservation = {
  // The caller's own name for it, given back with its outcome.
  observationId: string | null;
  // undefined: the model abstained, and there is nothing to record.
  change: CommercialChange | undefined;
};

export const parseObservations = (
  body: unknown,
  { tenantId, client, now }: { tenantId: string; client: string; now: number },
): ParsedObservation[] => {
  const request = readRecord(body, 'body', [
    'schema_version',
    'revision',
    'occurred_at',
    'observations',
  ]);

  if (request.schema_version !== 1) {
    return refuse('schema_version');
  }

  const revision = readPattern(request.revision, REVISION_PATTERN, 'revision');
  const occurredAt = readOccurredAt(request.occurred_at, now);
  const { observations } = request;

  if (!Array.isArray(observations) || observations.length > MAXIMUM_OBSERVATIONS) {
    return refuse('observations');
  }

  return observations.map((entry: unknown): ParsedObservation => {
    const observation = readRecord(entry, 'observation', [
      'observation_id',
      'tool',
      'params',
      'source_ref',
      'source_sha256',
      'turn',
      'start',
      'end',
      'supersedes_id',
    ]);
    const observationId = isDefined(observation.observation_id)
      ? readUuid(observation.observation_id, 'observation_id')
      : null;

    if (observation.tool === 'abstain') {
      return { observationId, change: undefined };
    }

    const tool =
      typeof observation.tool === 'string' && isObservationTool(observation.tool)
        ? observation.tool
        : refuse('tool');
    const sourceRef = readSourceReference(observation.source_ref, tenantId);

    // Taken, as the extractor gives it, and dropped: an answer of one word can
    // be guessed from its hash.
    if (isDefined(observation.source_sha256)) {
      readPattern(observation.source_sha256, SHA256_PATTERN, 'source_sha256');

      // A revision is a hash too, of the extractor's own definition.
      if (revision === observation.source_sha256) {
        return refuse('revision');
      }
    }

    const spanStart = readOffset(observation.start, 'start');
    const spanEnd = readOffset(observation.end, 'end');

    if (spanEnd <= spanStart) {
      return refuse('end');
    }

    return {
      observationId,
      change: {
        idempotencyKey: observationKey([
          sourceRef,
          revision,
          tool,
          spanStart,
          spanEnd,
        ]),
        kind: tool,
        ...readParameters(tool, observation.params),
        taskRef: null,
        actor: serviceActor(client),
        occurredAt,
        sourceRef,
        sourceTurn: isDefined(observation.turn) ? readOffset(observation.turn, 'turn') : null,
        spanStart,
        spanEnd,
        revision,
        supersedesId: isDefined(observation.supersedes_id)
          ? readUuid(observation.supersedes_id, 'supersedes_id')
          : null,
      },
    };
  });
};

const readTaskReference = (value: unknown, tenantId: string): string | null =>
  value === null ? null : readReference(value, tenantId, 'task_ref');

export const parsePromise = (
  body: unknown,
  { tenantId, client, now }: { tenantId: string; client: string; now: number },
): CommercialChange => {
  const request = readRecord(body, 'body', ['idempotency_key', 'occurred_at', 'task_ref']);

  return {
    ...withoutSource,
    idempotencyKey: `promise:${readUuid(request.idempotency_key, 'idempotency_key')}`,
    kind: 'set_promise',
    code: null,
    until: null,
    untilReason: null,
    taskRef: readTaskReference(request.task_ref, tenantId),
    actor: serviceActor(client),
    occurredAt: readOccurredAt(request.occurred_at, now),
    supersedesId: null,
  };
};

const CORRECTABLE_AXES = ['intent', 'resolution', 'contact_restriction', 'promise'] as const;

const readCorrectedValue = (
  value: unknown,
  tenantId: string,
): Pick<CommercialChange, 'kind' | 'code' | 'until' | 'untilReason' | 'taskRef'> => {
  const set = readRecord(value, 'set', ['axis', 'op', 'value', 'until', 'until_reason']);
  const axis = readOneOf(set.axis, CORRECTABLE_AXES, 'set.axis');
  const noDate = { until: null, untilReason: null };

  if (axis !== 'resolution' && (isDefined(set.until) || isDefined(set.until_reason))) {
    return refuse('set.until');
  }

  if (axis !== 'contact_restriction' && isDefined(set.op)) {
    return refuse('set.op');
  }

  switch (axis) {
    case 'intent':
      return {
        kind: 'set_intent',
        code: readOneOf(set.value, COMMERCIAL_INTENTS, 'set.value'),
        taskRef: null,
        ...noDate,
      };
    case 'resolution':
      return {
        kind: 'set_resolution',
        code: readOneOf(set.value, COMMERCIAL_RESOLUTIONS, 'set.value'),
        taskRef: null,
        ...readUntil(set.until, set.until_reason),
      };
    case 'contact_restriction':
      return {
        // One by its name, never the list: a list would silently lift what was
        // added since the person looked.
        kind:
          readOneOf(set.op, ['add', 'remove'] as const, 'set.op') === 'add'
            ? 'add_contact_restriction'
            : 'remove_contact_restriction',
        code: readOneOf(set.value, CONTACT_RESTRICTIONS, 'set.value'),
        taskRef: null,
        ...noDate,
      };
    case 'promise':
      return {
        kind: 'set_promise',
        code: null,
        taskRef: readTaskReference(set.value, tenantId),
        ...noDate,
      };
  }
};

// A person's correction: what they say holds from now, and the observation it
// replaces, if it replaces one. With no value it only takes one back.
export const parseCorrection = (
  body: unknown,
  { tenantId, subject, now }: { tenantId: string; subject: string; now: number },
): { change: CommercialChange; expectedVersion: number } => {
  const request = readRecord(body, 'body', [
    'idempotency_key',
    'expected_version',
    'supersedes_id',
    'set',
  ]);
  const supersedesId = isDefined(request.supersedes_id)
    ? readUuid(request.supersedes_id, 'supersedes_id')
    : null;

  if (!isDefined(request.set) && supersedesId === null) {
    return refuse('set');
  }

  return {
    expectedVersion: readOffset(request.expected_version, 'expected_version'),
    change: {
      ...withoutSource,
      idempotencyKey: `correction:${readUuid(request.idempotency_key, 'idempotency_key')}`,
      ...(isDefined(request.set)
        ? readCorrectedValue(request.set, tenantId)
        : {
            kind: 'retract' as const,
            code: null,
            until: null,
            untilReason: null,
            taskRef: null,
          }),
      actor: `human:${subject}`,
      occurredAt: new Date(now),
      supersedesId,
    },
  };
};

const SUBJECT_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

// Whose claim is released: the caller's own, unless they name its holder.
export const parseRelease = (body: unknown, subject: string): string => {
  const request = readRecord(body ?? {}, 'body', ['held_by']);

  return isDefined(request.held_by)
    ? readPattern(request.held_by, SUBJECT_PATTERN, 'held_by')
    : subject;
};
