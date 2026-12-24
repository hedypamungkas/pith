import { createContext, runInContext } from "node:vm";

const slot: { run?: () => unknown } = {};
const context = createContext(slot);

/**
 * Runs synchronous code and throws if it takes longer than `ms`. A plain timer
 * cannot do this, because the code being limited blocks the event loop. This is
 * a time limit only, not a sandbox. `fn` must not call `withTimeLimit` itself.
 */
export function withTimeLimit<T>(ms: number, fn: () => T): T {
  slot.run = fn;
  try {
    return runInContext("run()", context, { timeout: ms }) as T;
  } finally {
    slot.run = undefined;
  }
}
