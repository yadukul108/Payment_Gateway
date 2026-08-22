import test from "node:test";
import assert from "node:assert/strict";

import {
  queuePaymentReconciliation,
  getReconciliationQueue,
} from "../services/reconciliationQueue.js";

test("queuePaymentReconciliation returns a job reference and exposes the queue", async () => {
  const job = await queuePaymentReconciliation("507f191e810c19729de860ea");
  assert.ok(job, "job should be created");
  assert.ok(job.id, "job should have an id");
  assert.ok(getReconciliationQueue(), "queue should be available");
});
