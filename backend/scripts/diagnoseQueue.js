import { queuePaymentReconciliation, getReconciliationQueue } from "../services/reconciliationQueue.js";

const run = async () => {
  try {
    const queue = getReconciliationQueue();
    console.log("queue exists", !!queue);
    const job = await queuePaymentReconciliation("507f191e810c19729de860ea");
    console.log("job id", job && job.id);
    console.log("queue ok", !!getReconciliationQueue());
    process.exit(0);
  } catch (error) {
    console.error("QUEUE_ERROR", error);
    process.exit(1);
  }
};

run();
