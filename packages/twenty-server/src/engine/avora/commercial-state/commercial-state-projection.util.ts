import { isDefined } from 'twenty-shared/utils';

import { type AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import {
  type ChangeKind,
  type CommercialIntent,
  type CommercialResolution,
  CONTACT_RESTRICTIONS,
  type ContactRestriction,
  isObservationTool,
  type UntilReason,
} from 'src/engine/avora/commercial-state/commercial-state.types';

export type ProjectableChange = Pick<
  AvoraOpportunityCommercialChangeEntity,
  | 'id'
  | 'kind'
  | 'code'
  | 'until'
  | 'untilReason'
  | 'taskRef'
  | 'actor'
  | 'occurredAt'
  | 'resultingVersion'
  | 'supersedesId'
  | 'sourceRef'
>;

export type CommercialProjection = {
  intent: CommercialIntent;
  resolution: CommercialResolution;
  resolutionUntil: string | null;
  resolutionUntilReason: UntilReason | null;
  contactRestrictions: ContactRestriction[];
  needsPerson: boolean;
  promiseTaskRef: string | null;
};

const isByPerson = ({ actor }: ProjectableChange): boolean => actor.startsWith('human:');

// At the same moment a person outranks a reopening, that an observation, and
// that the bare fact that the customer answered: it says what the answer was.
const authority = (change: ProjectableChange): number => {
  if (isByPerson(change)) {
    return 2;
  }

  switch (change.kind) {
    case 'reopen':
      return 1;
    case 'reply_received':
      return -1;
    default:
      return 0;
  }
};

const byTimeThenAuthority = (left: ProjectableChange, right: ProjectableChange): number =>
  left.occurredAt.getTime() - right.occurredAt.getTime() ||
  authority(left) - authority(right) ||
  Number(left.resultingVersion) - Number(right.resultingVersion);

// What was superseded no longer counts, whatever became of its successor.
export const activeChanges = <TChange extends ProjectableChange>(
  changes: readonly TChange[],
): TChange[] => {
  const superseded = new Set(changes.map(({ supersedesId }) => supersedesId).filter(isDefined));

  return changes.filter(({ id }) => !superseded.has(id)).sort(byTimeThenAuthority);
};

// The newest change of these kinds, and the observations of the same moment
// that disagree with it: one message can say two things.
const newestOf = (changes: readonly ProjectableChange[], kinds: readonly ChangeKind[]) => {
  const candidates = changes.filter(({ kind }) => kinds.includes(kind));
  const newest: ProjectableChange | undefined = candidates[candidates.length - 1];

  if (!isDefined(newest)) {
    return { newest: undefined, isContradicted: false, sameMoment: [] };
  }

  const sameMoment =
    authority(newest) > 0
      ? [newest]
      : candidates.filter(
          (change) =>
            authority(change) === 0 &&
            change.occurredAt.getTime() === newest.occurredAt.getTime(),
        );

  return {
    newest,
    isContradicted: sameMoment.some(({ code }) => code !== newest.code),
    sameMoment,
  };
};

const projectIntent = (changes: readonly ProjectableChange[]): CommercialIntent => {
  const { newest, isContradicted } = newestOf(changes, ['record_intent', 'set_intent', 'reopen']);

  return !isDefined(newest) || newest.kind === 'reopen' || isContradicted
    ? 'unknown'
    : (newest.code as CommercialIntent);
};

const projectResolution = (
  changes: readonly ProjectableChange[],
): Pick<CommercialProjection, 'resolution' | 'resolutionUntil' | 'resolutionUntilReason'> => {
  const { newest, isContradicted, sameMoment } = newestOf(changes, [
    'record_outcome',
    'set_resolution',
    'reopen',
    'reply_received',
  ]);
  const withoutDate = { resolutionUntil: null, resolutionUntilReason: null };

  if (!isDefined(newest) || newest.kind === 'reopen') {
    return { resolution: 'unanswered', ...withoutDate };
  }

  // A customer who said two things at once is waiting for a person to ask, and
  // one whose answer nobody has interpreted for somebody to read it.
  if (isContradicted || newest.kind === 'reply_received') {
    return { resolution: 'awaiting_us', ...withoutDate };
  }

  // The latest date of that moment, so that the order of arrival decides nothing.
  const dated = [...sameMoment].sort((left, right) =>
    `${left.until ?? ''}${left.untilReason ?? ''}` < `${right.until ?? ''}${right.untilReason ?? ''}`
      ? 1
      : -1,
  )[0];

  return {
    resolution: newest.code as CommercialResolution,
    resolutionUntil: dated.until,
    resolutionUntilReason: dated.untilReason,
  };
};

// By what was known, not by when it happened.
const isSettledBy = (
  change: ProjectableChange,
  decision: ProjectableChange | undefined,
): boolean =>
  isDefined(decision) && Number(decision.resultingVersion) > Number(change.resultingVersion);

// Each one asked for adds to those that hold, in the order of their list. Only
// a person lifts any: all of them by deciding "none", or one by taking back
// the change that set it.
//
// An opt-out that arrives late still holds: whoever decided "none" before it
// came could not have meant it.
const projectRestrictions = (changes: readonly ProjectableChange[]): ContactRestriction[] => {
  const lifted = changes
    .filter(({ kind, code }) => kind === 'set_contact_restriction' && code === 'none')
    .pop();
  const asked = new Set(
    changes
      .filter(
        (change) =>
          ['record_contact_preference', 'set_contact_restriction'].includes(change.kind) &&
          (!isDefined(lifted) || byTimeThenAuthority(change, lifted) > 0),
      )
      .map(({ code }) => code),
  );

  if (changes.some((change) => change.kind === 'opted_out' && !isSettledBy(change, lifted))) {
    asked.add('no_automated');
  }

  return CONTACT_RESTRICTIONS.filter((restriction) => asked.has(restriction));
};

// Until a person who has seen it says how the customer may be contacted.
const projectNeedsPerson = (changes: readonly ProjectableChange[]): boolean => {
  const decisions = changes.filter(({ kind }) => kind === 'set_contact_restriction');

  return changes.some(
    (change) =>
      change.kind === 'reply_received' &&
      change.code === 'possible_opt_out' &&
      !decisions.some((decision) => isSettledBy(change, decision)),
  );
};

// The state is derived from the whole history, never stepped from the last
// state: an observation that arrives late takes its place in time and cannot
// undo a newer decision.
export const projectCommercialState = (
  changes: readonly ProjectableChange[],
): CommercialProjection => {
  const active = activeChanges(changes);

  return {
    intent: projectIntent(active),
    ...projectResolution(active),
    contactRestrictions: projectRestrictions(active),
    needsPerson: projectNeedsPerson(active),
    promiseTaskRef: newestOf(active, ['set_promise']).newest?.taskRef ?? null,
  };
};

const MAXIMUM_EVIDENCE_REFS = 50;

// Where the observations that still count were made, the newest first.
export const evidenceRefs = (changes: readonly ProjectableChange[]): string[] =>
  [
    ...new Set(
      activeChanges(changes)
        .filter(({ kind }) => isObservationTool(kind))
        .reverse()
        .map(({ sourceRef }) => sourceRef)
        .filter(isDefined),
    ),
  ].slice(0, MAXIMUM_EVIDENCE_REFS);
