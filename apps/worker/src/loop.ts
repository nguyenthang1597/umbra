/**
 * Runs `task` repeatedly, pausing `intervalMs` after each run, so a slow run
 * never overlaps the next one.
 */
export const startLoop = (
  task: () => Promise<void>,
  intervalMs: number,
  onError: (error: unknown) => void,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let closed = false;

  const run = async () => {
    try {
      await task();
    } catch (error) {
      onError(error);
    }
    if (!closed) {
      timer = setTimeout(tick, intervalMs);
    }
  };
  const tick = () => {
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
  };
};
