/**
 * How much more a measurement costs on an input four times as large. About 4
 * means linear and about 16 quadratic.
 *
 * A busy machine can slow down either side of one comparison, so the lowest of
 * a few counts. That hides no quadratic cost, which shows in all of them.
 */
export function growth(compare: () => number): number {
  let lowest = Infinity;
  for (let attempt = 0; attempt < 5 && lowest >= LINEAR_BELOW; attempt++) {
    lowest = Math.min(lowest, compare());
  }
  return lowest;
}

/** Between the two, with room for noise on both sides. */
export const LINEAR_BELOW = 10;
