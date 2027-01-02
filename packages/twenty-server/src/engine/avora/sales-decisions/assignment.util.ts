import { createHash } from 'crypto';

import { type Arm } from 'src/engine/avora/sales-decisions/sales.types';

export type ExperimentDefinition = {
  key: string;
  version: number;
  controlProbability: number;
  variants: readonly string[];
};

const DRAW_HEX_DIGITS = 12;
const DRAW_RANGE = 16 ** DRAW_HEX_DIGITS;

// The draw follows from the sale and the experiment, so two first calls at
// once, or one made again after its row was lost, come out the same. Lead ids
// are random, and with them the draw.
//
// The probability is that of treatment, in either group: the share the sale
// faced, not the one it got. The variants share the treatment evenly.
export const drawAssignment = (
  { key, version, controlProbability, variants }: ExperimentDefinition,
  opportunityId: string,
): { arm: Arm; variant: string | null; probability: number } => {
  const digest = createHash('sha256').update(`${key}/${version}/${opportunityId}`).digest('hex');
  const draw = parseInt(digest.slice(0, DRAW_HEX_DIGITS), 16) / DRAW_RANGE;

  // To the four decimals the share is stored with: 1 - 0.7 is not 0.3.
  const probability = Number((1 - controlProbability).toFixed(4));

  if (draw < controlProbability) {
    return { arm: 'control', variant: null, probability };
  }

  const index = Math.floor(((draw - controlProbability) / probability) * variants.length);

  return {
    arm: 'treatment',
    variant: variants[Math.min(index, variants.length - 1)],
    probability,
  };
};
