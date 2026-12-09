/**
 * Date.now standing still but for the steps a test takes, so the time budget of one check is spent
 * by the bridges it verifies rather than by how fast the machine runs: 20 s at 312.5 ms a bridge are
 * 64 bridges.
 */
export const BRIDGE_STEP_MILLIS = 312.5;

export function steppedClock(step = BRIDGE_STEP_MILLIS): { tick(): void; restore(): void } {
  const real = Date.now;
  let now = real.call(Date);
  Date.now = () => now;
  return {
    tick() { now += step; },
    restore() { Date.now = real; },
  };
}
