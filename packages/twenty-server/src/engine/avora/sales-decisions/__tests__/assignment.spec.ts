import { randomUUID } from 'crypto';

import { drawAssignment } from 'src/engine/avora/sales-decisions/assignment.util';

const EXPERIMENT = {
  key: 'scout_question',
  version: 1,
  controlProbability: 0.2,
  variants: ['price', 'open_point'],
};

describe('drawAssignment', () => {
  it('draws the same group again, and another for another version', () => {
    const ids = Array.from({ length: 200 }, () => randomUUID());
    const draw = (version: number) =>
      ids.map((id) => drawAssignment({ ...EXPERIMENT, version }, id).arm);

    expect(draw(1)).toEqual(draw(1));
    expect(draw(2)).not.toEqual(draw(1));
  });

  it('keeps to an 80/20 split, and says 0.8 in both groups', () => {
    const size = 20_000;
    const counts = new Map<string, number>();

    for (let index = 0; index < size; index++) {
      const { arm, variant, probability } = drawAssignment(EXPERIMENT, randomUUID());

      expect(probability).toBe(0.8);
      expect(variant === null).toBe(arm === 'control');
      counts.set(variant ?? arm, (counts.get(variant ?? arm) ?? 0) + 1);
    }

    // More than six standard deviations wide.
    for (const [group, share] of [
      ['control', 0.2],
      ['price', 0.4],
      ['open_point', 0.4],
    ] as const) {
      expect(Math.abs((counts.get(group) ?? 0) / size - share)).toBeLessThan(0.025);
    }
  });
});
