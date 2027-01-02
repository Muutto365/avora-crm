import { createHash } from 'crypto';

import { type DecisionInputs } from 'src/engine/avora/commercial-state/commercial-state.types';

const canonical = (value: unknown): unknown =>
  typeof value === 'object' && value !== null
    ? Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, entry]) => [key, canonical(entry)])
    : value;

// Over every decision input, the live record fields included: a person who
// moves the stage in the CRM changes no version, and a decision made before
// that must still be seen to be stale.
export const decisionDigest = ({ stage: _stage, do_not_contact: _mark, ...inputs }: DecisionInputs): string =>
  createHash('sha256').update(JSON.stringify(canonical(inputs))).digest('hex');
