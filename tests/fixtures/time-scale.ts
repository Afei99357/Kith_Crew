/**
 * How long tests wait, scaled for slow machines: every wait, and vitest's own limits, are
 * multiplied by KITH_TEST_TIME_SCALE. A test that really hangs still fails; one that is merely
 * slow gets the time it needs.
 *
 * The default is 3 on macOS, 1 elsewhere: on macOS each git command takes about 11 ms just to
 * start (1.5 ms on Linux), and a task test runs hundreds of them, so even a fast Mac runs the
 * suite several times slower. In CI (CI is set, as GitHub Actions does) it doubles, to 2 on Linux
 * and 6 on macOS: shared runners are smaller and less steady than a developer's machine, and
 * waits missed there, a different few each run. The variable overrides it either way.
 */
const given = Number(process.env.KITH_TEST_TIME_SCALE);
const fallback = (process.platform === "darwin" ? 3 : 1) * (process.env.CI ? 2 : 1);
export const TIME_SCALE = Math.max(1, given || fallback);

export const scaled = (ms: number) => ms * TIME_SCALE;
