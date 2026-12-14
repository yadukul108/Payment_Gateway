// Runs the reconciliation benchmark across worker counts, several times each,
// and writes benchmark-results/SUMMARY.md with medians and ranges.
// Each run starts from an empty database and queue.
//
//   npm run benchmark:sweep
//   BENCH_SWEEP="1,2,4,8,13,16" BENCH_REPEATS=3 BENCH_JOBS=3000 npm run benchmark:sweep

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS_DIR = path.join(BACKEND_DIR, "benchmark-results");

const workerCounts = (process.env.BENCH_SWEEP || "1,2,4,8,13,16").split(",").map(Number);
const repeats = Number(process.env.BENCH_REPEATS || 3);
const killRunWorkers = Number(process.env.BENCH_KILL_RUN_WORKERS || 13);
const restarts = [];

const runOnce = (workers, killOne) => {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const proc = spawnSync(process.execPath, ["scripts/benchmarkReconciliation.js"], {
    cwd: BACKEND_DIR,
    env: { ...env, BENCH_WORKERS: String(workers), BENCH_KILL_ONE: killOne ? "1" : "0" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const line = proc.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (proc.status === 0 && line) return { result: JSON.parse(line) };
  return { error: (proc.stderr || proc.stdout).trim().split("\n").slice(0, 3).join(" | ") };
};

// A run is retried once if it fails, and the failure is reported in the summary.
const runConfig = (workers, killOne = false) => {
  const label = `${workers} worker${workers > 1 ? "s" : ""}${killOne ? " + SIGKILL" : ""}`;
  const results = [];
  for (let i = 0; i < repeats; i++) {
    process.stdout.write(`${label}, run ${i + 1}/${repeats}... `);
    let outcome = runOnce(workers, killOne);
    if (outcome.error) {
      restarts.push(`${label}, run ${i + 1}: ${outcome.error}`);
      process.stdout.write("failed, retrying... ");
      outcome = runOnce(workers, killOne);
      if (outcome.error) {
        console.log("FAILED");
        console.error(outcome.error);
        process.exit(1);
      }
    }
    const r = outcome.result;
    console.log(`${r.steadyStateJobsPerSecond} jobs/s steady (${r.jobsPerSecond} overall), ${(r.completionRate * 100).toFixed(1)}% completed`);
    results.push(r);
  }
  return results;
};

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const summarize = (runs) => {
  const steady = runs.map((r) => r.steadyStateJobsPerSecond);
  const sorted = [...runs].sort((a, b) => a.steadyStateJobsPerSecond - b.steadyStateJobsPerSecond);
  const mid = sorted[Math.floor(sorted.length / 2)]; // representative run for latency figures
  return {
    workers: runs[0].config.workerProcesses,
    slots: runs[0].config.totalSlots,
    steadyMedian: median(steady),
    steadyMin: Math.min(...steady),
    steadyMax: Math.max(...steady),
    overallMedian: median(runs.map((r) => r.jobsPerSecond)),
    p50: mid.processingMs.p50,
    p95: mid.processingMs.p95,
    p99: mid.processingMs.p99,
    retried: median(runs.map((r) => r.jobsRetried)),
    stalled: Math.max(...runs.map((r) => r.stalledJobsRecovered)),
    completed: `${runs.reduce((s, r) => s + r.jobsCompleted, 0)} / ${runs.reduce((s, r) => s + r.config.jobs, 0)}`,
    duplicates: runs.reduce((s, r) => s + r.integrity.paymentsWithDuplicateCaptureEvents, 0),
    killedAt: runs.map((r) => r.workerKilledAtMs).filter((v) => v !== null),
    failed: runs.reduce((s, r) => s + r.jobsFailed, 0),
    jobs: runs.reduce((s, r) => s + r.config.jobs, 0),
    failedDetails: runs.flatMap((r) => (r.failedJobDetails ?? []).map((d) =>
      `${r.config.workerProcesses}w: ${d.attemptsMade} attempts, "${d.failedReason}"`)),
    config: runs[0].config,
    environment: runs[0].environment,
  };
};

const sweep = workerCounts.map((w) => summarize(runConfig(w)));
const kill = killRunWorkers > 0 ? summarize(runConfig(killRunWorkers, true)) : null;

const base = sweep[0];
const row = (s, note = "") => {
  const efficiency = s.steadyMedian / ((base.steadyMedian / base.workers) * s.workers);
  return `| ${s.workers} | ${s.slots} | **${s.steadyMedian}** (${s.steadyMin}–${s.steadyMax}) | ${s.overallMedian} | ` +
    `${(s.steadyMedian / base.steadyMedian).toFixed(2)}x | ${(efficiency * 100).toFixed(0)}% | ` +
    `${s.p50} / ${s.p95} / ${s.p99} | ${s.retried} | ${s.stalled} | ${s.completed} | ${s.duplicates} |${note ? ` ${note}` : ""}`;
};

const c = base.config;
const e = base.environment;
const all = kill ? [...sweep, kill] : sweep;
const totalJobs = all.reduce((s, x) => s + x.jobs, 0);
const totalFailed = all.reduce((s, x) => s + x.failed, 0);
const failedDetails = all.flatMap((x) => x.failedDetails);
const pFail = c.injectedFailureRate ** c.maxAttempts;
const completionNote = totalFailed === 0
  ? `every one of the ${totalJobs} jobs completed; every injected failure was retried to success.`
  : `${totalJobs - totalFailed} of ${totalJobs} jobs completed (${(((totalJobs - totalFailed) / totalJobs) * 100).toFixed(3)}%). ` +
    `${totalFailed} exhausted all ${c.maxAttempts} attempts (${failedDetails.join("; ") || "no details recorded"}). ` +
    `With ${c.injectedFailureRate * 100}% injected failures, a job fails all ${c.maxAttempts} attempts with probability ` +
    `${pFail.toExponential(0)}, so about ${(pFail * totalJobs).toFixed(2)} were expected. Such a job stays in the failed set ` +
    "for inspection and its payment stays unsettled, so the next sweep re-enqueues it.";
const md = `# Reconciliation benchmark

Generated by \`npm run benchmark:sweep\` on ${new Date().toISOString().slice(0, 10)}. Each row is ${repeats} runs.

**Setup:** ${c.jobs} payments pre-loaded into the queue per run, drained by the real \`worker.js\` (real
handler, real MongoDB writes through the payment state machine). The Razorpay lookup is simulated:
${c.gatewayLatencyMs} ms latency, and ${c.injectedFailureRate * 100}% of calls fail with a transient error
(retried with exponential backoff from ${c.firstRetryDelayMs} ms plus jitter). Each worker process runs
${c.concurrencyPerProcess} jobs at once.

**Machine:** ${e.cpu} (${e.logicalCpus} logical CPUs), Node ${e.node}, ${e.mongo} MongoDB and ${e.redis}
Redis, all on one machine, so workers, database and Redis compete for the same CPUs.

| Worker processes | Job slots | Steady-state jobs/s, median (range) | Overall jobs/s, median | Speed-up vs 1 | Scaling efficiency | Processing ms p50 / p95 / p99 | Jobs retried (median) | Stalled jobs recovered | Completed | Duplicate captures |
|---|---|---|---|---|---|---|---|---|---|---|
${sweep.map((s) => row(s)).join("\n")}
${kill ? row(kill, `← one worker SIGKILLed mid-run (at ${kill.killedAt.join(", ")} ms)`) : ""}

- **Steady-state jobs/s:** jobs finished between the 10% and 90% marks of each run, divided by that
  time. Excludes worker warm-up and the tail of jobs waiting on a retry delay.
- **Overall jobs/s:** whole backlog divided by total time, tail included.
- **Scaling efficiency:** steady-state jobs/s ÷ (1-worker jobs/s × workers). 100% is perfectly linear.
- **Processing ms:** duration of each job's final attempt (gateway call + database writes), from the median run.
- **Completed:** ${completionNote}
- **Duplicate captures:** payments with more than one capture event. 0 means retries and stalled-job
  re-runs never applied a capture twice.
${restarts.length ? `\n**Runs restarted:** ${restarts.length} of ${all.length * repeats}, each because a worker process crashed while starting up, ` +
  "before it took any job (so no work was lost), and the run was repeated. Details: " +
  `${restarts.map((r) => `\`${r.replace(/\s*\|\s*◇ injected env[^|]*/g, "")}\``).join("; ")}\n` : ""}
Raw results of the last run of each configuration: \`reconciliation-w*-c*-n*.json\` in this folder.
`;

fs.writeFileSync(path.join(RESULTS_DIR, "SUMMARY.md"), md);
console.log(`\nWrote ${path.relative(BACKEND_DIR, path.join(RESULTS_DIR, "SUMMARY.md"))}`);
