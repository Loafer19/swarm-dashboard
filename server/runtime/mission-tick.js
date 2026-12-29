// In-process guard so overlapping mission ticks cannot run at the same time.
// The interval and the deferred kick share one flag, matching playbook ticks.

export function createMissionTickGuard() {
  let ticking = false;
  return {
    get inFlight() {
      return ticking;
    },
    async run(fn) {
      if (ticking) return { skipped: true };
      ticking = true;
      try {
        await fn();
        return { skipped: false };
      } finally {
        ticking = false;
      }
    },
  };
}
