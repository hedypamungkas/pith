interface HostState {
  active: number;
  /** Earliest time (ms epoch) the next job on this host may start. */
  nextStart: number;
  /** Settles when the last job with a delay has ended. Those run one at a time. */
  turn: Promise<void>;
  waiters: Array<() => void>;
}

const IDLE_HOSTS_BEFORE_PRUNE = 1000;

async function waitUntil(time: number): Promise<void> {
  // A timer can fire slightly early, so check the clock again.
  for (let ms = time - Date.now(); ms > 0; ms = time - Date.now()) {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }
}

/** Limits how many page jobs run at once per host, and leaves a pause between them.
 *  One instance is shared by every crawl of an engine. Jobs start in the order
 *  they were requested. */
export class HostPacer {
  private readonly hosts = new Map<string, HostState>();

  constructor(private readonly maxPerHost: number) {
    if (!(maxPerHost >= 1)) throw new Error("The per-host limit must be at least 1");
  }

  /** Run `job` when `host` has a free slot. With a delay, it also waits until the
   *  previous job with a delay has ended and `delayMs` more has passed. Counting from the
   *  end, not the start, keeps requests apart however long each takes to reach the site. */
  async run<T>(host: string, delayMs: number, job: () => Promise<T>): Promise<T> {
    const state = this.stateFor(host);
    if (state.active + 1 > this.maxPerHost) {
      // The finishing job hands its slot over, so `active` stays unchanged.
      await new Promise<void>((resolve) => state.waiters.push(resolve));
    } else {
      state.active += 1;
    }
    let endTurn: (() => void) | undefined;
    try {
      if (delayMs > 0) {
        const previous = state.turn;
        state.turn = new Promise((resolve) => (endTurn = resolve));
        await previous;
      }
      await waitUntil(state.nextStart);
      return await job();
    } finally {
      if (endTurn) {
        state.nextStart = Date.now() + delayMs;
        endTurn();
      }
      const next = state.waiters.shift();
      if (next) next();
      else state.active -= 1;
    }
  }

  private stateFor(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      if (this.hosts.size >= IDLE_HOSTS_BEFORE_PRUNE) this.prune();
      state = { active: 0, nextStart: 0, turn: Promise.resolve(), waiters: [] };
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
