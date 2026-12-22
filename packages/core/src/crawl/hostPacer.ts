interface HostState {
  active: number;
  /** Earliest time (ms epoch) the next request to this host may start. */
  nextStart: number;
  waiters: Array<() => void>;
}

const IDLE_HOSTS_BEFORE_PRUNE = 1000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Limits how many page jobs run at once per host, and spaces out their starts.
 *  One instance is shared by every crawl of an engine. Jobs start in the order
 *  they were requested. */
export class HostPacer {
  private readonly hosts = new Map<string, HostState>();

  constructor(private readonly maxPerHost: number) {
    if (!(maxPerHost >= 1)) throw new Error("The per-host limit must be at least 1");
  }

  /** Run `job` when `host` has a free slot, at least `delayMs` after the previous
   *  start on that host. */
  async run<T>(host: string, delayMs: number, job: () => Promise<T>): Promise<T> {
    const state = this.stateFor(host);
    if (state.active + 1 > this.maxPerHost) {
      // The finishing job hands its slot over, so `active` stays unchanged.
      await new Promise<void>((resolve) => state.waiters.push(resolve));
    } else {
      state.active += 1;
    }
    try {
      const now = Date.now();
      const start = Math.max(now, state.nextStart);
      state.nextStart = start + delayMs;
      if (start > now) await wait(start - now);
      return await job();
    } finally {
      const next = state.waiters.shift();
      if (next) next();
      else state.active -= 1;
    }
  }

  private stateFor(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      if (this.hosts.size >= IDLE_HOSTS_BEFORE_PRUNE) this.prune();
      state = { active: 0, nextStart: 0, waiters: [] };
      this.hosts.set(host, state);
    }
    return state;
  }

  private prune(): void {
    const now = Date.now();
    for (const [host, state] of this.hosts) {
      if (state.active === 0 && state.nextStart <= now) this.hosts.delete(host);
    }
  }
}
