import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

// Duration budgets must survive host wall-clock adjustments. The sync service's
// audit debounce uses monotonic time too, so changing Date.now cannot exhaust
// this polling budget before the service has had time to flush.
export async function eventually(description, check, timeout = 20_000) {
  const until = performance.now() + timeout;
  while (performance.now() < until) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
