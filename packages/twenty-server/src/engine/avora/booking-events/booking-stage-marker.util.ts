import { isDefined } from 'twenty-shared/utils';

import {
  LEAD_OPEN_STAGE,
  LEGACY_LEAD_OPEN_STAGE,
  NOTE_TITLE_FOR_LEAD_EVENT,
} from 'src/engine/avora/booking-events/booking-event.util';

export const STAGE_REPAIR_NOTE_TITLE = 'Stage set from booking';

// The line each note of a status-changing event ends with: the stage booking
// derived, and whether the opportunity could take it.
//
//   Booking stage set: X                     X was applied, or a person's own
//                                            stage was left in place on purpose
//   Booking stage not available: X, kept Y   the workspace had no option X;
//                                            the opportunity stayed in Y
//   Booking stage: X                         written before the two were told
//                                            apart, or by a person to keep
//                                            their stage
//
// The note that closes a lead as lost adds the stage to return to if the lead
// is opened again:
//
//   Stage before closing: Y
export type StageMarker = {
  kind: 'set' | 'not_available' | 'plain';
  stage: string;
  keptStage?: string;
  stageBeforeClosing?: string;
};

const STAGE_MARKER_PATTERN =
  /^Booking stage(?:: ([A-Z0-9_]+)| set: ([A-Z0-9_]+)| not available: ([A-Z0-9_]+)(?:, kept ([A-Z0-9_]+))?)$/m;

const STAGE_BEFORE_CLOSING_PATTERN = /^Stage before closing: ([A-Z0-9_]+)$/m;

export const stageBeforeClosingLine = (stage: string): string =>
  `Stage before closing: ${stage}`;

// The stage a booking took a move from, told by the note of the booking's
// event: when it won the move, or had it wait for review.
const STAGE_BEFORE_BOOKING_PATTERN = /^Stage before booking: ([A-Z0-9_]+)$/m;

export const stageBeforeBookingLine = (stage: string): string =>
  `Stage before booking: ${stage}`;

export const parseStageBeforeBooking = (markdown: string): string | undefined =>
  STAGE_BEFORE_BOOKING_PATTERN.exec(markdown)?.[1];

export const stageSetLine = (stage: string): string =>
  `Booking stage set: ${stage}`;

export const stageNotAvailableLine = (
  stage: string,
  keptStage: string | undefined,
): string =>
  `Booking stage not available: ${stage}` +
  (isDefined(keptStage) ? `, kept ${keptStage}` : '');

export const parseStageMarker = (markdown: unknown): StageMarker | undefined => {
  if (typeof markdown !== 'string') {
    return undefined;
  }

  const match = STAGE_MARKER_PATTERN.exec(markdown);

  if (match === null) {
    return undefined;
  }

  const [, plain, set, notAvailable, keptStage] = match;

  if (isDefined(set)) {
    const stageBeforeClosing = STAGE_BEFORE_CLOSING_PATTERN.exec(markdown)?.[1];

    return {
      kind: 'set',
      stage: set,
      ...(isDefined(stageBeforeClosing) ? { stageBeforeClosing } : {}),
    };
  }

  if (isDefined(notAvailable)) {
    return {
      kind: 'not_available',
      stage: notAvailable,
      ...(isDefined(keptStage) ? { keptStage } : {}),
    };
  }

  return { kind: 'plain', stage: plain };
};

type StageNote = { title?: string | null; markdown?: unknown };

// The newest stage marker of an opportunity's notes (newest first), and the
// index of the note that carries it.
//
// An open lead used to share its stage with a saved quote. Such a marker is
// read as the lead's own stage, still owed and kept in the shared one, so the
// opportunity moves only if nobody has moved it since. A plain marker stays
// plain: its stage may never have been applied at all.
// A repair's note does not say what it repaired; the marked note before it does.
export const newestStageMarker = (
  notes: StageNote[],
): { marker: StageMarker; index: number } | undefined => {
  const marked = notes.flatMap(({ title, markdown }, index) => {
    const marker = parseStageMarker(markdown);

    return isDefined(marker) ? [{ title, marker, index }] : [];
  });
  const newest = marked[0];

  if (!isDefined(newest)) {
    return undefined;
  }

  const origin = marked.find(({ title }) => title !== STAGE_REPAIR_NOTE_TITLE);
  const { marker, index } = newest;

  if (
    origin?.title !== NOTE_TITLE_FOR_LEAD_EVENT.agreement_opened ||
    marker.stage !== LEGACY_LEAD_OPEN_STAGE
  ) {
    return { marker, index };
  }

  return {
    marker: {
      kind: marker.kind === 'plain' ? 'plain' : 'not_available',
      stage: LEAD_OPEN_STAGE,
      keptStage:
        marker.kind === 'not_available' ? marker.keptStage : LEGACY_LEAD_OPEN_STAGE,
    },
    index,
  };
};
