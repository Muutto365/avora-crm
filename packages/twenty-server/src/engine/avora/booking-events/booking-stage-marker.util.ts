import { isDefined } from 'twenty-shared/utils';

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
export type StageMarker = {
  kind: 'set' | 'not_available' | 'plain';
  stage: string;
  keptStage?: string;
};

const STAGE_MARKER_PATTERN =
  /^Booking stage(?:: ([A-Z0-9_]+)| set: ([A-Z0-9_]+)| not available: ([A-Z0-9_]+)(?:, kept ([A-Z0-9_]+))?)$/m;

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
    return { kind: 'set', stage: set };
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
