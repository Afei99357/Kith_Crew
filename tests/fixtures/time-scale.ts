/**
 * How long tests wait, scaled for slow machines: every wait, and vitest's own limits, are
 * multiplied by KITH_TEST_TIME_SCALE. A test that really hangs still fails; one that is merely
 * slow gets the time it needs.
 *
 * The default is 3 on macOS, 1 elsewhere: on macOS each git command takes about 11 ms just to
 * start (1.5 ms on Linux), and a task test runs hundreds of them, so even a fast Mac runs the
 * suite several times slower. The variable overrides it either way.
 */
const given = Number(process.env.KITH_TEST_TIME_SCALE);
export const TIME_SCALE = Math.max(1, given || (process.platform === "darwin" ? 3 : 1));

export const scaled = (ms: number) => ms * TIME_SCALE;
