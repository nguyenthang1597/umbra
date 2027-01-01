/**
 * Runs `task` repeatedly, pausing `intervalMs` after each run, so a slow run
 * never overlaps the next one. Calling `wake()` triggers an immediate pass (or
 * coalesces one follow-up pass if a run is currently in flight).
 */
export const startLoop = (
  task: () => Promise<void>,
  intervalMs: number,
  onError: (error: unknown) => void,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let inFlight = false;
  let rerunRequested = false;
  let closed = false;
  const isClosed = () => closed;

  const scheduleNext = () => {
    if (isClosed()) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(tick, intervalMs);
  };

  const run = async () => {
    inFlight = true;
    try {
      do {
        rerunRequested = false;
        try {
          await task();
        } catch (error) {
          onError(error);
        }
      } while (rerunRequested && !isClosed());
    } finally {
      inFlight = false;
      scheduleNext();
    }
  };

  const tick = () => {
    if (closed || inFlight) {
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    running = run();
  };
  tick();

  return {
    /** Waits for the current run to finish. */
    async close() {
      closed = true;
      clearTimeout(timer);
      await running;
    },
    /** Triggers an immediate pass or coalesces one after the active pass. */
    wake() {
      if (closed) {
        return;
      }
      if (inFlight) {
        rerunRequested = true;
        return;
      }
      tick();
    },
  };
};
