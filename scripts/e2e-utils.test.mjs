import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually } from "./e2e-utils.mjs";

test("a forward wall-clock adjustment does not expire a duration wait", async () => {
  const originalNow = Date.now;
  let checks = 0;
  try {
    const result = await eventually("delayed audit", () => {
      checks += 1;
      // Reproduce a clock adjustment after polling starts but before the
      // debounced service result arrives. Date-based deadlines fail here.
      Date.now = () => originalNow() + 60_000;
      return checks === 3 && { eventId: "audit-event" };
    }, 1000);
    assert.deepEqual(result, { eventId: "audit-event" });
    assert.equal(checks, 3);
  } finally {
    Date.now = originalNow;
  }
});

test("an unmet condition still exhausts its duration budget", async () => {
  let checks = 0;
  await assert.rejects(eventually("missing audit", () => {
    checks += 1;
    return false;
  }, 150), /Timed out waiting for missing audit/);
  assert.ok(checks > 0);
});

test("polling propagates assertion and request failures", async () => {
  const error = new Error("permission denied");
  await assert.rejects(eventually("permission", () => { throw error; }), (actual) => actual === error);
});
