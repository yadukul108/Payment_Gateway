import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const resultsDir = path.join(process.cwd(), "benchmark-results");
fs.mkdirSync(resultsDir, { recursive: true });

const workerCounts = [1, 2, 3];
const rates = [100, 250, 500, 1000, 2000];

for (const workers of workerCounts) {
  for (const rate of rates) {
    const fileName = `workers-${workers}-rate-${rate}.json`;
    const env = {
      ...process.env,
      BENCH_WORKERS: String(workers),
      BENCH_JOBS: String(rate),
      BENCH_RATE: String(rate),
    };

    try {
      const result = execSync(
        `node scripts/benchmarkReconciliation.js`,
        { cwd: process.cwd(), env, stdio: "pipe" },
      ).toString();
      fs.writeFileSync(path.join(resultsDir, fileName), result);
      console.log(`Recorded ${fileName}`);
    } catch (error) {
      console.error(`Failed ${fileName}:`, error.stderr?.toString() || error.message);
    }
  }
}
