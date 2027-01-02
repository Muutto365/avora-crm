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
  // An answer that may be another sale's says nothing of this one.
  const ofThisSale = changes.filter(
    ({ kind, code }) => kind !== 'reply_received' || code !== 'ambiguous',
  );
  const { newest, isContradicted, sameMoment } = newestOf(ofThisSale, [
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

const RESTRICTION_KINDS: readonly ChangeKind[] = [
  'record_contact_preference',
  'add_contact_restriction',
  'remove_contact_restriction',
];

// Whoever decided before it was recorded cannot have meant it, whenever it
// happened: an opt-out holds also when it arrives late.
const isKnownTo = (change: ProjectableChange, decision: ProjectableChange): boolean =>
  Number(change.resultingVersion) < Number(decision.resultingVersion);

// Each one asked for adds to those that hold, in the order of their list. Only
// a person lifts one: by removing it, or by taking back the change that set it.
const projectRestrictions = (changes: readonly ProjectableChange[]): ContactRestriction[] =>
  CONTACT_RESTRICTIONS.filter((restriction) => {
    const ofIt = changes.filter(
      ({ kind, code }) => RESTRICTION_KINDS.includes(kind) && code === restriction,
    );
    const newest: ProjectableChange | undefined = ofIt[ofIt.length - 1];
    const removals = ofIt.filter(({ kind }) => kind === 'remove_contact_restriction');

    return (
      (isDefined(newest) && newest.kind !== 'remove_contact_restriction') ||
      (restriction === 'no_automated' &&
        changes.some(
          (change) =>
            change.kind === 'opted_out' && !removals.some((removal) => isKnownTo(change, removal)),
        ))
    );
  });

// Settled by a person who says of automated messages whether they may go on,
// or that no contact may.
const projectNeedsPerson = (changes: readonly ProjectableChange[]): boolean => {
  const decisions = changes.filter(
    ({ kind, code }) =>
      (code === 'no_automated' &&
        ['add_contact_restriction', 'remove_contact_restriction'].includes(kind)) ||
      (code === 'no_contact' && kind === 'add_contact_restriction'),
  );

  return changes.some(
    (change) =>
      change.kind === 'reply_received' &&
      (change.code === 'possible_opt_out' || change.code === 'ambiguous') &&
      !decisions.some((decision) => isKnownTo(change, decision)),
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
