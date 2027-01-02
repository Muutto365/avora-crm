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
  // Somebody has to read an answer before anything is automated again.
  needsPerson: boolean;
  // The customer answered, and no person has settled it since. Apart from the
  // resolution: nothing that is observed or happens lifts it.
  replyUnsettled: boolean;
  promiseTaskRef: string | null;
};

const isByPerson = ({ actor }: ProjectableChange): boolean => actor.startsWith('human:');

// At the same moment a person outranks a reopening, and that an observation.
const authority = (change: ProjectableChange): number => {
  if (isByPerson(change)) {
    return 2;
  }

  return change.kind === 'reopen' ? 1 : 0;
};

const byTimeThenAuthority = (left: ProjectableChange, right: ProjectableChange): number =>
  left.occurredAt.getTime() - right.occurredAt.getTime() ||
  authority(left) - authority(right) ||
  Number(left.resultingVersion) - Number(right.resultingVersion);

const isRestriction = ({ code }: ProjectableChange): boolean =>
  CONTACT_RESTRICTIONS.some((restriction) => restriction === code);

// What was superseded no longer counts, whatever became of its successor. But a
// service that reads a message again never lifts a restriction that way.
export const activeChanges = <TChange extends ProjectableChange>(
  changes: readonly TChange[],
): TChange[] => {
  const supersededBy = (actors: readonly TChange[]): Set<string> =>
    new Set(actors.map(({ supersedesId }) => supersedesId).filter(isDefined));
  const superseded = supersededBy(changes);
  const takenBackByPerson = supersededBy(changes.filter(isByPerson));

  return changes
    .filter((change) => !(isRestriction(change) ? takenBackByPerson : superseded).has(change.id))
    .sort(byTimeThenAuthority);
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
  ]);
  const withoutDate = { resolutionUntil: null, resolutionUntilReason: null };

  if (!isDefined(newest) || newest.kind === 'reopen') {
    return { resolution: 'unanswered', ...withoutDate };
  }

  // A customer who said two things at once is waiting for a person to ask.
  if (isContradicted) {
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

// Nobody can have meant what was recorded after they decided, whenever it
// happened.
const isKnownTo = (change: ProjectableChange, decision: ProjectableChange): boolean =>
  Number(change.resultingVersion) < Number(decision.resultingVersion);

// Each one asked for adds to those that hold, in the order of their list. Only
// a person lifts one: by removing it, or by taking back the change that set it.
const projectRestrictions = (changes: readonly ProjectableChange[]): ContactRestriction[] =>
  CONTACT_RESTRICTIONS.filter((restriction) => {
    const ofIt = changes.filter(
      ({ kind, code }) => RESTRICTION_KINDS.includes(kind) && code === restriction,
    );
    const removals = ofIt.filter(({ kind }) => kind === 'remove_contact_restriction');

    return ofIt.some(
      (change) =>
        change.kind !== 'remove_contact_restriction' &&
        !removals.some((removal) => isKnownTo(change, removal)),
    );
  });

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
    // No change recorded so far is an answer.
    needsPerson: false,
    replyUnsettled: false,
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
