import { describe, expect, test } from "bun:test";

import { startLoop } from "./loop";

describe("startLoop", () => {
  test("wakes immediately before the fallback interval and never overlaps runs", async () => {
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    let releaseSecondRun: (() => void) | undefined;

    const loop = startLoop(
      async () => {
        runs += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (runs === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondRun = resolve;
          });
        }
        active -= 1;
      },
      60_000,
      () => {
        throw new Error("unexpected loop error");
      },
    );

    // Initial tick runs immediately.
    await Bun.sleep(20);
    expect(runs).toBe(1);

    // Calling wake() while sleeping triggers run #2 immediately without waiting 60s.
    loop.wake();
    await Bun.sleep(20);
    expect(runs).toBe(2);
    expect(active).toBe(1);

    // Bursting wake() while run #2 is in flight coalesces into exactly one follow-up run (#3).
    loop.wake();
    loop.wake();
    loop.wake();
    expect(runs).toBe(2);

    releaseSecondRun!();
    await Bun.sleep(25);
    expect(runs).toBe(3);
    expect(maxActive).toBe(1);

    await loop.close();
    // wake() after close is a no-op.
    loop.wake();
    await Bun.sleep(20);
    expect(runs).toBe(3);
  });
});
