# Payment Gateway: Interview Prep Guide

**What this guide covers.** It's written from the point of view of a principal engineer and a FAANG-level interviewer, and it matches the code as it stands now.

**How to use it:**
1. Learn the pitch (§0) and the numbers to memorise (Appendix C).
2. Read Phase 5 (your three CV bullets) before every interview.
3. Use Phases 1–4 for the follow-up questions.

**Ground rule:** every claim on your CV has a test or a measurement behind it (Appendix C lists them). Don't claim anything beyond that. When something is still a known gap (§3.3), say so before the interviewer finds it.

**Before you link the repo on your CV:**
- Commit the work.
- Read the whole diff, so you can explain every line in your own words. Interviewers ask "why", not "what".
- Run `npm run test:integration` once more.

---

## 0. The 30-second pitch (memorise it, then be ready to defend every word)

> "It's a payment backend for an e-commerce checkout: Node.js/Express 5, MongoDB, Redis and Razorpay. I built it around three correctness guarantees.
>
> First, **idempotency**. Orders take an `Idempotency-Key`, and I hash the canonicalised request with SHA-256. Redis `SET NX` is the fast-path lock, and a MongoDB unique index is the guarantee. Fifty concurrent retries with the same key create exactly one order, whether Redis is up or down.
>
> Second, **one payment state machine**. The client callback, Razorpay's webhook and the reconciliation worker all go through a single compare-and-set transition function. Webhooks are HMAC-verified over the raw bytes in constant time, and every delivery is deduplicated by event id, so duplicate and out-of-order events can't corrupt state.
>
> Third, **asynchronous reconciliation** on BullMQ. It asks Razorpay for the real status of payments that both other paths missed. It retries transient errors with backoff and jitter, and it survives a SIGKILLed worker. I benchmarked it: near-linear scaling to 13 worker processes, about 380 jobs/s, and zero duplicate settlements under injected failures."

**The framing that wins interviews is defence in depth for payment confirmation.** There are three paths and one state machine:
- **Client callback:** fast but unreliable (the user can close the tab).
- **Webhook:** reliable but asynchronous, and delivered at-least-once in any order.
- **Reconciliation:** the eventual-consistency backstop.

---

# PHASE 1: Architecture & Data Flow

## 1.1 Component map

```
 React SPA (Vite)           Express 5 API process (index.js → app.js)                MongoDB 8.2 (standalone)
 ┌──────────────┐ JSON/HTTP ┌────────────────────────────────────────────┐   BSON   ┌───────────────────────────┐
 │CustomerForm  │─────────▶│ /webhook: express.raw (Buffer, 1 MB)        │─────────▶│ customers   products      │
 │OrderForm     │           │ others:   express.json   CORS *             │◀─────────│ orders (items embedded)   │
 │ (UUID key per│◀─────────│ routes → [idempotency mw] → controllers     │          │ payments    paymentevents │
 │  intent)     │           │            └──▶ paymentStateMachine ◀──┐    │          └─────────────▲─────────────┘
 │PaymentForm   │           └──┬──────────────┬───────────────┬──────┼────┘                        │
 │ Razorpay JS  │              │ HTTPS (SDK)  │ fail-fast     │ BullMQ add                         │
 └──────┬───────┘              ▼              ▼ ioredis       ▼                                    │
        │ checkout modal  Razorpay API     Redis (Docker) ── idem:* / lock:* keys                  │
        └───────────────▶  │  │            │               └─ payment-reconciliation queue         │
                           │  └─ webhook POST ▶ /api/payments/webhook   │ job scheduler (sweep)    │
                           │                                            ▼                          │
                           └──── orders.fetchPayments ◀── worker.js × N processes ─────────────────┘
                                                          reconciliationHandler → paymentStateMachine
```

**There are two deployable processes:**
- **API:** `npm start`. It holds no state of its own and doesn't schedule anything.
- **Worker:** `npm run worker`, as many processes as you like. It runs reconciliation jobs, and it registers the sweep schedule. The schedule is stored in Redis, so there's exactly one sweep however many processes call it.

They share the Mongoose models and the queue name. They never call each other directly: commands go through Redis, and state lives in MongoDB.

**Code layout:**

| Layer | Files |
|---|---|
| HTTP | [app.js](backend/app.js) (routes, body parsers, CORS); [index.js](backend/index.js) (boot: env, Mongo, index check, Redis) |
| Idempotency | [idempotency.middleware.js](backend/middlewares/idempotency.middleware.js), [idempotencyStore.js](backend/services/idempotencyStore.js), [config/redis.js](backend/config/redis.js) (Lua fencing scripts), [utils/hash.js](backend/utils/hash.js) |
| Payment state | [paymentStateMachine.js](backend/services/paymentStateMachine.js): the **only** code that changes `payments.status` |
| Signatures | [utils/signature.js](backend/utils/signature.js): fail-closed secrets, HMAC, `timingSafeEqual` |
| Reconciliation | [gateway.js](backend/services/gateway.js) (Razorpay lookup and error classification), [reconciliationHandler.js](backend/services/reconciliationHandler.js), [reconciliationQueue.js](backend/services/reconciliationQueue.js), [reconciliationSweep.js](backend/services/reconciliationSweep.js), [worker.js](backend/worker.js) |
| Evidence | [tests/](backend/tests) (29 integration tests), [scripts/benchmarkReconciliation.js](backend/scripts/benchmarkReconciliation.js), [benchmark-results/SUMMARY.md](backend/benchmark-results/SUMMARY.md) |

## 1.2 Request flows, end to end

### Flow A: Create order (the idempotent path)

1. **Client.** [OrderForm.jsx](frontend/src/components/OrderForm.jsx) builds `{customer_id, products:[{product_id, quantity}]}`. The `Idempotency-Key` is a `crypto.randomUUID()` created **once per checkout intent** and kept in a ref. It's reused on every retry and reset after success or when the cart changes. The body is sent with `JSON.stringify`. **(serialisation #1)**
2. **Parsing.** `express.json` parses the body. **(deserialisation #1)** The webhook route is excluded: it gets `express.raw` instead.
3. **`checkIdempotency`.**
   - It validates the key format (`^[A-Za-z0-9_.:-]{8,255}$`) and checks that `customer_id` is a 24-hex string.
   - `computeRequestHash` canonicalises the body: only `customer_id` and `products`, products sorted by id, types coerced. That goes through `JSON.stringify` and then SHA-256. **(serialisation #2)**
   - Then `SET idem:order:{customer}:{key} {state:"processing", hash, token} NX PX 30000`:
     - **Won:** continue to the controller.
     - **Exists with a different hash:** 422.
     - **Exists and still `processing`:** 409 with `Retry-After: 1`.
     - **Exists and `completed`:** replay the stored status and body, with the header `Idempotent-Replayed: true`.
     - **Redis unreachable:** continue in *degraded mode*, relying on the MongoDB backstop.
4. **`createOrder`.**
   - Validate the input. Any 4xx releases the key, so a corrected retry can reuse it.
   - Look up the customer with `Customer.findById`, then the products with `Product.find({$in})`.
   - Compute the total from **database prices, not client prices**, and keep a price snapshot in `unit_price`.
   - **One `Order.create` writes the order, its embedded items, `idempotency_key` and `request_hash` atomically.**
   - On E11000 from `uniq_customer_idempotency_key`, load the existing order. If the hash matches, replay it; otherwise return 422.
   - On success, `completeIdempotency` runs a Lua *compare-token-then-SET*, keeping the response for 24 h, and returns 201.
5. **Storage and response.** Mongoose casts to ObjectId and Number and the driver encodes BSON. **(serialisation #3)** `res.json` turns ObjectIds into hex strings. **(serialisation #4)**

**Round trips per order: 3 to Mongo** (customer, products, insert) **and 2 to Redis** (SET NX, Lua replace). The old design needed about 7 Mongo round trips.

### Flow B: Create payment (idempotent per order)

`POST /payments/create` runs these steps:
1. Validate `order_id`, then `Order.findById`. Reject if the order is already paid or cancelled.
2. Take a Redis lock `lock:payment-create:{orderId}` with `NX PX 30000`. If it's held, return 409.
3. **Reuse an existing `created` payment** if there is one (200, `reused: true`).
4. Otherwise, convert rupees to paise (`Math.round(x*100)`) and make a synchronous HTTPS call to Razorpay `orders.create`.
5. `Payment.create` with status `created`. On E11000 from `uniq_open_payment_per_order`, return the payment that won the race.
6. Insert a `created` event, then return 201 with `razorpay_order_id`, the amount and the public key.
7. The lock is released in `finally`, but only if this request still owns it.

### Flow C: Checkout and client verification

1. The Razorpay modal takes the payment, and the browser `handler` receives `{payment_id, order_id, signature}`.
2. `POST /payments/verify`:
   - **Type-check the ids** (`^pay_…`, `^order_…`, must be strings). This blocks NoSQL operator injection.
   - **Fail closed** if `RAZORPAY_KEY_SECRET` is missing.
   - Compare `HMAC_SHA256(order_id|payment_id, key_secret)` with the signature using `timingSafeEqual`.
   - `Payment.findOne({gateway_order_id})`, which is now backed by a unique index.
   - **`payments.fetch(payment_id)`** gets the authoritative status. Reject if the order id or amount doesn't match. If Razorpay can't be reached, record `authorized` and let the webhook or reconciliation confirm the capture later.
   - Call `transitionPayment(target)`.
3. The response is 200 with `payment_status` (`captured`, or `authorized` while waiting for capture), or 400 if the payment failed.

### Flow D: Webhook

1. Razorpay calls `POST /api/payments/webhook`, and `express.raw` hands the handler a **Buffer**.
2. Fail closed: if the secret is missing, return **500**, so Razorpay keeps retrying until it's configured.
3. Compute the HMAC over the Buffer and compare in constant time. Only then run `JSON.parse`.
4. Ignore anything without a payment entity (200).
5. `Payment.findOne({gateway_order_id})`.
6. `recordEvent({dedupe_key: "webhook:" + x-razorpay-event-id})`. If the header is missing, fall back to a SHA-256 of the raw body. A duplicate key means "already recorded".
7. Map `payment.authorized`, `payment.captured` and `payment.failed` to a transition, and **apply it even on duplicates**: it's idempotent, and it repairs state if an earlier delivery crashed halfway.
8. Return 200 with `{duplicate, applied, payment_status}`.

**The response code *is* the retry strategy:**

| Response | Meaning | Razorpay's reaction |
|---|---|---|
| 2xx | Processed, duplicate, or deliberately ignored | Stops retrying |
| 5xx | Our fault | Redelivers later |
| 4xx | Bad signature or malformed request | Not worth fixing by retrying |

### Flow E: Reconciliation

- **Manual:** `POST /payments/reconcile` with `payment_id`, or with `order_id`, in which case the latest attempt is used.
  - Sets `reconciliation_status: pending` **before** enqueueing.
  - Calls `queue.add(…, {deduplication: {id: "reconcile:<paymentId>"}})` and returns **202 Accepted**.
- **Scheduled:** a BullMQ job scheduler (`upsertJobScheduler("reconciliation-sweep", {every: 10 min})`) creates one `sweep-stale-payments` job per interval. The worker runs `enqueueStalePayments`:
  - **Statuses:** created, authorized and failed (a failed attempt can be followed by a successful one).
  - **Time window:** created more than 5 minutes ago (give the webhook a chance first) and less than 24 hours ago (abandoned checkouts stop being polled).
  - **Skips** payments checked within the last 5 minutes.
  - **Batches:** pages by `_id` in batches of 500 (up to 5,000 per sweep) and enqueues each batch with `addBulk`.
- **Worker:** `reconcilePayment(id)`.
  1. Re-read the payment (only the id travels in the job: the claim-check pattern) and mark it `in_progress`.
  2. Call Razorpay **`orders.fetchPayments(gateway_order_id)`** and reduce all attempts to one outcome: any captured, then any authorized, then all failed, then never paid.
  3. A **discrepancy** (the amount differs, or we say captured and Razorpay doesn't) records one `reconciliation_failed` event and throws `UnrecoverableError`, so there are no retries.
  4. If the gateway is ahead of us, call `transitionPayment`. Mark the payment `succeeded`.
  5. **Transient errors** (network, 429, 5xx) are rethrown, so BullMQ retries with exponential backoff plus jitter. **Permanent errors** (other 4xx) throw `UnrecoverableError`.

### All serialisation boundaries in one list

| # | Where | Format | Gotcha to mention |
|---|---|---|---|
| 1 | Browser → API | JSON over HTTP | Numbers are IEEE-754 doubles |
| 2 | Idempotency hash | Canonical JSON → SHA-256 | `JSON.stringify` key order follows insertion order, so the object is built explicitly and products are sorted |
| 3 | Idempotency record | JSON string in Redis, decoded by `cjson` inside Lua | The owner token sits inside the JSON, and the Lua scripts compare it before writing |
| 4 | Mongoose ↔ Mongo | BSON | String→ObjectId casting; `Mixed` fields (`payload`) skip validation |
| 5 | API → client | `res.json` / `toJSON` | ObjectId becomes a hex string |
| 6 | BullMQ job data | JSON in a Redis hash (msgpack for some internals) | Only the id goes into the job, never the document (claim-check) |
| 7 | Razorpay SDK | JSON over HTTPS | Amounts in paise (integer minor units) |
| 8 | Webhook HMAC | **Raw bytes** (Buffer) | Never re-serialise before verifying |

## 1.3 How the components talk to each other

- **Layering:** routes → middleware → controllers → **services** (state machine, idempotency store, gateway, queue) → models. Controllers handle HTTP, and the rules about money live in the services.
- **One writer for payment status.** `transitionPayment(paymentId, to, {gatewayPaymentId, source})` is the only function that changes `payments.status`.
  - It runs one `findOneAndUpdate` whose filter includes the allowed from-states (**compare-and-set**).
  - Only the caller that wins records the transition event.
  - **Every** caller then runs `syncOrder`, which is idempotent, so the order always ends up agreeing with the payment.
- **The legal transitions:**

  | To | Allowed from |
  |---|---|
  | `authorized` | `created`, `failed` |
  | `captured` | `created`, `authorized`, `failed` |
  | `failed` | `created`, `authorized`, and only for the same attempt (or when no attempt is recorded yet) |
  | `refunded` | `captured` |

  Nothing moves a captured payment backwards.
- **API ↔ worker** communicate only through Redis and MongoDB. The worker scales on its own and survives API restarts.

## 1.4 Single points of failure and bottlenecks (current)

| Component | Failure mode | What happens now |
|---|---|---|
| MongoDB (standalone, no replica set) | Node down | Everything is down. **Multi-document transactions are impossible**, which is why order items are embedded and correctness relies on single-document atomicity and unique indexes |
| Redis (single instance) | Down | **Orders and payments keep working** (degraded mode). The fail-fast client errors within 500 ms instead of hanging. The Mongo unique indexes still prevent duplicates. Concurrent payment creation can then call Razorpay more than once, but only one open payment is stored. Reconciliation pauses until Redis is back. |
| Redis | Evicts keys | Needs `maxmemory-policy noeviction` for BullMQ. A lost idempotency key is caught by the Mongo backstop |
| Razorpay call inside `createPayment` | Slow or down gateway | **Still no explicit timeout or circuit breaker** (an open gap, §3.3). Verify degrades gracefully: if the fetch fails it records `authorized` |
| Single Node event loop | CPU work (JSON parse, HMAC, Mongoose hydration) | Head-of-line blocking. Body limits: 1 MB on the webhook route, 100 KB default on JSON routes |
| Worker processes | One gets SIGKILLed | Its active jobs stall. The lock expires (30 s in production) and another worker takes them over, at least once. Measured: 5 stalled jobs recovered per kill run, 0 duplicate captures |

---

# PHASE 2: Tech Stack Interrogation

### Node.js + Express 5
- **Pros here:**
  - The workload is I/O-bound (MongoDB, Razorpay, Redis), which suits a non-blocking event loop.
  - One language across the stack.
  - Express 5 forwards rejected promises from async handlers to the error middleware natively.
  - Route-scoped body parsers made the raw-body webhook easy: `express.raw` only on `/webhook`.
- **Cons:** the CPU path is single-threaded; there's no static typing for money and state code (no TypeScript); and there's no built-in schema validation (validation is hand-written regex and type checks).
- **Alternatives:**
  - **Fastify:** JSON-Schema validation and serialisation built in, and faster on benchmarks.
  - **NestJS:** dependency injection and modules for larger teams.
  - Go or Java/Spring are the "real payments company" answers.
- **Justification:** *"The bottleneck is network I/O to Mongo, Redis and Razorpay, not CPU, so an event-loop runtime gives high concurrency per process with little memory. In production I'd add TypeScript and zod or JSON-Schema validation at the edge."*

### MongoDB + Mongoose: **the choice you'll be grilled on hardest**
- **Pros:**
  - The document model fits schemaless gateway payloads (`PaymentEvent.payload`).
  - **Single-document atomicity**: order and items are one embedded document, written in one insert.
  - **Partial unique indexes** gave three backstops: one order per (customer, key), one open payment per order, one audit row per `dedupe_key`.
  - Sharding is built in.
- **Cons for payments:**
  - Money needs ACID across records.
  - Multi-document transactions need a replica set (this deployment is standalone) and cost more than in an RDBMS.
  - There are no foreign keys or CHECK constraints.
- **Alternatives:**
  - **PostgreSQL:** ACID by default, `SELECT … FOR UPDATE`, UNIQUE/FK/CHECK constraints, `NUMERIC` for money, and `INSERT … ON CONFLICT DO NOTHING` for idempotency in one statement.
  - **MySQL/InnoDB:** the same story.
- **Honest justification (don't claim Mongo is better for payments; it isn't):** *"I chose Mongo for speed of iteration and because webhook payloads are schemaless. That made me responsible for atomicity. I designed so that every invariant lives in one document or one unique index: items embedded in the order, a compare-and-set on one payment document, and partial unique indexes as backstops. A multi-document invariant, 'captured payment ⇒ paid order', is kept by an idempotent `syncOrder` that runs on every redelivery, verify retry and reconciliation, so it converges. If I rebuilt the ledger I'd use Postgres. Many real systems split it: a relational ledger plus a document store for events."*

### Redis (two roles) + BullMQ
- **Role 1: the idempotency fast path.**
  - `SET NX PX` is an atomic "create if absent" with native expiry, so there's no TTL-monitor churn in Mongo.
  - Lua scripts make "compare the owner token, then write" atomic, which is a **fencing token**.
  - It uses a **separate fail-fast client** (`enableOfflineQueue: false`, `commandTimeout: 500`). The BullMQ client queues commands forever, which would hang checkouts during a Redis outage.
- **Role 2: BullMQ.**
  - Retries with exponential backoff plus **jitter**.
  - **Deduplication** (`deduplication: {id}`).
  - **Stalled-job recovery**: a lock with `lockDuration`, renewed while the job runs; `stalledInterval`; `maxStalledCount: 2`.
  - **Job schedulers** (`upsertJobScheduler`).
  - `UnrecoverableError`, `addBulk`.
  - Every state change is an atomic Lua script.
- **Cons:**
  - Persistence depends on AOF/RDB settings, and replication is **asynchronous**, so a failover can lose recent writes. That's why Redis is never the only guarantee.
  - BullMQ needs `noeviction`.
  - On Redis Cluster, a queue lives in one hash slot, so a single queue can't be sharded.
  - Delivery is **at-least-once**.
- **Alternatives:**
  - **RabbitMQ:** acks and dead-letter exchanges.
  - **Kafka:** a durable log with replay and per-partition ordering; overkill here.
  - **SQS:** visibility timeout and DLQ.
  - **pg-boss:** the queue lives in Postgres, so enqueueing can be transactional with the state change.
- **Justification:** *"Reconciliation is a retry-heavy background workload. I needed backoff, dedup, crash recovery and a singleton schedule, not log replay. BullMQ gives all of that on Redis I already run for idempotency, with no extra broker to operate."*

### Razorpay
- **Why:** INR, UPI, cards and netbanking; a Stripe-like Orders API; signed checkout callbacks and signed webhooks.
- **Alternatives:** **Stripe** (PaymentIntents, native `Idempotency-Key`: the reference design for what you built), Cashfree, PayU.
- **Know the protocol cold:**
  - The order is created server-side with a fixed amount, so the client can't change it.
  - Checkout returns `razorpay_signature = HMAC_SHA256(order_id + "|" + payment_id, key_secret)`.
  - Webhooks are signed with a **separate** webhook secret over the raw body, and carry `x-razorpay-event-id`. Redeliveries reuse the same id.
  - **One Razorpay order can have several payment attempts.** That's why `orders.fetchPayments` returns a list and the state machine scopes failures to their attempt.

### React + Vite (frontend)
- A minimal test harness. *"The frontend is a console that shows request and response logs. The real product is the backend."*
- **Know one thing deeply:** the idempotency key is created once per checkout intent, not per click (§3.1, fix #4).

### `node:test`
- A zero-dependency runner.
- 29 integration tests across three suites, run serially (`--test-concurrency=1`) against a dedicated `payment_gateway_test` database with Redis running.
- The tests start the real Express app on an ephemeral port, and for the crash test they spawn real `worker.js` processes.

---

# PHASE 3: Deep Scrutiny (what an interviewer will probe)

Severity markers:
- 🔴 a correctness or money bug
- 🟠 reliability or security
- 🟡 quality

§3.1 and §3.2 are **bugs found in the original code and fixed**. They're your best interview stories: say what broke, why, the fix, and how you proved it. §3.3 lists **what's still open**. Name these yourself before the interviewer finds them.

## 3.1 Correctness and concurrency: found and fixed

**1. 🟠 Check-then-act race in idempotency (TOCTOU).**
- **Old:** `findOne(key)`, then `save()`. Two concurrent requests both saw nothing, and the unique index turned the second into a **500**.
- **Now:** a Redis `SET NX` makes "check and create" one atomic step. In degraded mode, the Mongo insert *is* the lock: catch E11000, load the existing order, replay it.
- **Proof:** 50 concurrent requests with the same key → 1×201 and 49×409.
- **Terms:** *TOCTOU, check-then-act, unique index as a mutex.*

**2. 🔴 A stuck `processing` record blocked a key for 24 hours.**
- **Old:** a crash after inserting the record locked the key for 24 hours.
- **Now:** a **30-second processing lease**, extended to 24 hours of retention only when the request completes. Every write after acquiring the key is fenced: the Lua script compares the owner token first, so a request whose lease expired can't overwrite or delete the record of the request that took over.
- **Terms:** *lease, fencing token.*

**3. 🔴 Non-atomic order creation caused orphans and duplicates.**
- **Old:** `Order.save` → `OrderItem.insertMany` → idempotency update were three writes. A failure between them deleted the key while the order survived, so a retry created a second order.
- **Now:** items are **embedded**. The order, its items, `idempotency_key` and `request_hash` are written in **one single-document insert**. `orderItem.model.js` is deleted. (MongoDB here is standalone, so transactions weren't an option, and embedding is the right document-model choice anyway because items are never queried on their own.)
- **Terms:** *dual-write problem, single-document atomicity.*

**4. 🔴 The frontend defeated the server's idempotency.**
- **Old:** a new `Math.random()` key was generated **on every click**, so a timeout followed by a retry looked like a new request.
- **Now:** one `crypto.randomUUID()` per checkout intent, kept in a ref, reused on retries, and reset on success or when the cart changes.
- **Line to use:** *"the key's lifetime must match the user's intent, not the HTTP request."*

**5. 🔴 `createPayment` wasn't idempotent.**
- **Old:** a double-click created two Razorpay orders and two Payment documents, and `/reconcile` then picked one arbitrarily.
- **Now:**
  - A per-order Redis lock, plus reuse of an open payment.
  - A partial unique index `{order_id}` where `status: "created"`.
  - Cancelled orders are rejected.
  - Reconcile by `order_id` takes the **latest** attempt.
- **Proof:** 20 concurrent creates → 1 Razorpay call and 1 open payment.

**6. 🔴 Lost updates and duplicate events: three writers, no atomic transitions.**
- **Old:** verify, webhook and worker each did *read → check status in JS → `save()`*.
  - Concurrent verify and webhook both inserted events.
  - Opposite-direction updates were last-writer-wins.
  - Verify appended a `captured` event on every replay.
- **Now:**
  - One `transitionPayment`: a conditional `findOneAndUpdate` (CAS); only the winner records the event.
  - Events carry a unique `dedupe_key` (`webhook:<event id>`, `transition:<status>:<pay_id>`).
- **Proof:** 10 verify calls plus 10 webhook redeliveries at once → **1 capture event, 1 delivery record**.
- **Terms:** *compare-and-set, optimistic concurrency, finite-state machine, idempotent consumer.*

**7. 🔴 "Payment captured, order still pending" was never repaired.**
- **Old:** a crash between saving the payment and saving the order left the customer charged with the order unpaid. The sweep skipped it, because the payment was already captured.
- **Now:** `syncOrder` is idempotent and runs on **every** call, not only for the caller that won. The next webhook redelivery, verify retry or reconciliation repairs it.
- **Proof:** a test simulates the crash and checks that a redelivery repairs the order.
- **Name the stronger pattern:** a **transactional outbox**, which needs transactions.

**8. 🟠 `verify` marked a payment `captured` on the client's word.**
- **Old:** a valid signature proves *authenticity*, not *capture*, but verify set `captured` anyway.
- **Now:** verify calls `payments.fetch` and uses Razorpay's status. It also checks that the payment's order id and amount match. With manual capture the payment stays `authorized` until the webhook confirms it.

**9. 🟠 Out-of-order failures across attempts.**
- **Scenario:** attempt 1's late `payment.failed` arrives after attempt 2 was authorized.
- **Fix:** a `failed` transition only applies when `gateway_payment_id` is null or belongs to the same attempt.
- **Proof:** a test covers the stale failure against a newer authorized attempt.

## 3.2 Reconciliation worker: found and fixed

**10. 🔴 The reconciler couldn't detect anything.**
- **Old:** `razorpayMock` derived the "remote" status *from the local status*, so the comparison was a tautology.
- **Now:** a real `orders.fetchPayments(gateway_order_id)` call, reducing all attempts to one outcome. The mock is deleted. `RECONCILIATION_GATEWAY=simulated` exists only for the benchmark and tests.

**11. 🔴 One failed job blocked a payment forever.**
- **Old:** a fixed `jobId` plus `removeOnFail: false`. BullMQ's `addStandardJob` Lua script treats an existing jobId in **any** state as a duplicate, so after one permanent failure every later enqueue was a silent no-op, while the API still said `202 queued`.
- **Now:** **`deduplication: {id: "reconcile:<paymentId>"}`**, which deduplicates only while a job is waiting, delayed or active. Failed jobs are kept for 7 days for inspection but don't block. The fake pre-check, which read `job.finished` (a field that doesn't exist), is deleted.
- **Proof:** a regression test fails a job permanently and then re-enqueues the same payment.

**12. 🟠 Deterministic errors were retried.**
- **Now:** errors are classified. Network errors, 429 and 5xx are **transient**: exponential backoff with 50% jitter. Other 4xx, discrepancies and a missing payment are **permanent**: `UnrecoverableError`, so the job fails immediately and a deduplicated `reconciliation_failed` event is recorded.
- **Terms:** *transient vs permanent failure, retry storm, jitter.*

**13. 🟠 The scheduler was wrong in five ways.**
- **Old:**
  - A `setInterval` **in every API replica**.
  - `$ne: "captured"`, which polled failed and refunded payments forever.
  - `limit(1000)` with no sort, which starved newer payments.
  - No index.
  - Sequential awaits.
- **Now:**
  - A BullMQ **job scheduler** registered by the worker: one schedule in Redis.
  - `$in: [created, authorized, failed]` with a time window.
  - A `{status, created_at}` index.
  - Paging by `_id`, and `addBulk`.

**14. 🟡 `reconcilePayments` overwrote the worker's result.**
- **Old:** it enqueued first and then set `pending`, so a fast worker's `succeeded` could be clobbered.
- **Now:** it sets `pending` first, then enqueues.

**15. 🟠 At-least-once delivery means the handler must be idempotent.** A stalled job is re-run. CAS transitions plus `dedupe_key` make a re-run harmless.
- **Proof:** in the benchmark kill runs, 5 jobs were recovered after the stall each time, with 0 duplicate captures. A real-SIGKILL test shows another process recovering the job about 2.5 s later.

**16. 🔴 Security fixes (from the webhook/verify review):**
- **Fail-open secrets.** `process.env.SECRET || ""` meant an empty-key HMAC that anyone could compute. **Now:** `getSecret` returns null and the request is refused, and startup prints a warning.
- **`!==` comparison**, which leaks timing. **Now:** `crypto.timingSafeEqual` on decoded digests, after a 64-hex format check.
- **NoSQL operator injection.** `{"razorpay_order_id": {"$ne": null}}` used to reach `findOne`; combined with the empty secret, it let anyone mark an arbitrary payment captured. **Now:** strict string and regex checks, and the order id and amount are checked against Razorpay.
- **`rawBody` copied on every route.** **Now:** `express.raw` only on `/webhook`.

**17. 🟠 Missing indexes.** `payments.gateway_order_id` is now unique; verify and webhook used to do a **collection scan** on every call. Also added:
- `payments{status, created_at}`
- `paymentevents{payment_id, created_at}`
- the partial unique indexes listed above

## 3.3 Still open (name these yourself, with the fix)

| # | Gap | Why it matters | Fix you'd describe |
|---|---|---|---|
| A | 🔴 **No authentication or authorisation**; CORS `*`; no rate limiting | Anyone can order for any `customer_id` or pay for any `order_id` (IDOR) and spam `/reconcile` (deduplication limits the damage) | JWT or session auth; take `customer_id` from the token, never the body; ownership checks; admin-only reconcile; Redis token-bucket rate limits; `helmet` |
| B | 🔴 **Money stored as floating-point rupees** (`total_amt`, `amount`) | `0.1 + 0.2 ≠ 0.3`. `Math.round(x*100)` papers over it only at the Razorpay boundary | Integer **paise** everywhere (as Razorpay and Stripe do) or `Decimal128`; validate the ₹1 minimum |
| C | 🟠 **No timeout or circuit breaker on `orders.create`** | A Razorpay brownout holds sockets open and piles up requests (Little's law, §3.4) | An explicit timeout, `opossum` circuit breaker, a bulkhead |
| D | 🟠 **Webhook processing is synchronous** (fast, but inside the request) | Under load a slow handler times out, Razorpay redelivers, and the work duplicates (harmless now, but wasted) | Verify, persist the raw event, **acknowledge with 200 immediately**, process from a queue |
| E | 🟠 **Webhook for an unknown `order_id` returns 200** | If a webhook ever arrives before its Payment row exists, the event is dropped (in this flow the row is saved before the client even has the Razorpay order id, but that's an assumption) | Return 5xx for "not found yet" within a grace period, or persist every verified event first |
| F | 🟠 Full webhook payloads (card and contact PII) stored unredacted; `createPayment` returns `rzpError.message` to clients | Compliance and information leakage | Redact before storing; generic client errors |
| G | 🟡 `refund.*` events not handled (the `captured → refunded` transition exists, but no webhook maps to it) | Refunds aren't tracked | Map `refund.processed` to `refunded` |
| H | 🟡 Customer creation is check-then-insert | A concurrent duplicate email gets a 500 instead of a 409 | Catch E11000 and return 409 (the same pattern as orders) |
| I | 🟡 Operations: no graceful shutdown in the API (the worker has one), `connectDB` exits on the first failure, `console.log` instead of structured logs and metrics | Dropped requests on deploy; no observability | SIGTERM handler, connection retry with backoff, pino with request ids, Prometheus metrics (§Q3.11) |
| J | 🟡 Degraded-mode payment creation | With Redis down, concurrent creates each call Razorpay (only one Payment is stored; the extra gateway orders expire unpaid) | Acceptable trade-off: say so. Or return 503 for payment creation while Redis is down |
| K | 🟡 `payment.created` event inserted after `Payment.create` (two writes) | A crash between them loses an audit row, not money | Accept, or an outbox |

## 3.4 Scalability: what breaks at 10,000 RPS, in order

1. **MongoDB write capacity on one primary.**
   - Each order is about 3 operations (2 reads and 1 insert), and the payment flow adds about 4 more. That's tens of thousands of operations per second on **one standalone node**, near what a single primary realistically sustains.
   - *Fix:* a replica set first (high availability, `w: majority`, and transactions become available), then cache products (they're read-mostly), then shard (table below).
2. **Razorpay latency inside the request** (about 200–800 ms).
   - Little's law: L = λ·W = 10,000 × 0.5 s = **5,000 requests in flight**.
   - Without timeouts or a breaker (gap C), a brownout takes the API down.
   - *Fix:* timeout, circuit breaker, bulkhead, and awareness of gateway rate limits.
3. **Redis idempotency keys.**
   - 10k/s × 86,400 s ≈ **864M keys a day** at 24 h retention.
   - Each key is about 200 B including the stored response, so roughly 170 GB of memory: too much for one node.
   - *Fix:* Redis Cluster (keys spread by hash slot, which is easy because every key is independent); store a compact response (status code plus order id); or shorten retention to the realistic retry window, since the Mongo backstop covers late retries anyway.
4. **The single event loop per process.** The API is now **stateless**, because the scheduler moved to the worker. Scale it horizontally behind a load balancer (K8s replicas or PM2 cluster mode).
5. **Connection pools.** The Mongoose default `maxPoolSize` is 100 per process, so 20 replicas means 2,000 connections, and Mongo pays memory for each. Size the pools deliberately.
6. **Webhooks.** Acknowledge fast and process asynchronously (gap D).
7. **Reconciliation.**
   - Measured near-linear scaling to 13 processes on a laptop (§Phase 5, bullet 3). In production the ceiling is **Razorpay's API rate limit**, not CPU. Use BullMQ's limiter (`limiter: {max, duration}`) and size the workers to it.
   - A queue lives in one Redis hash slot, so beyond one Redis node, **partition** it (`reconcile-{0..N}` by hash of the payment id).
   - The sweep is capped at 5,000 payments per run, so its throughput is at most 30,000 an hour at a 10-minute interval. Tune it.

**Sharding plan (if asked):**

| Collection | Shard key | Why |
|---|---|---|
| orders (items embedded) | `{customer_id: 1}` | Order history and the idempotency backstop `{customer_id, idempotency_key}` are per customer, so those queries are targeted, and the backstop stays enforceable because the shard key is its prefix |
| payments | `{order_id: 1}` | Keeps `uniq_open_payment_per_order` enforceable. Webhook and verify look up by `gateway_order_id`, which becomes scatter-gather unless you carry `order_id` in the Razorpay order's `receipt` or notes and look up by that |
| paymentevents | `{payment_id: 1}` | Append-heavy, read per payment. The global unique `dedupe_key` can't be enforced across shards, so make it `{payment_id, dedupe_key}` |

**Two rules drive this table. Bring them up yourself: they're a strong senior signal.**
- **MongoDB only enforces a unique index on a sharded collection when the shard key is a prefix of that index.** So every idempotency backstop must start with the shard key.
- **A hashed index can't enforce uniqueness.** Hashing spreads writes better, but it fights your unique constraints.

The catch with ranged keys: `customer_id` and `order_id` are ObjectIds, so new values grow monotonically and land on the last chunk, creating a hot shard. Pre-split the chunks or use zones, or shard on a hashed key and move the uniqueness check elsewhere. Never shard on `created_at` or `_id` alone.

## 3.5 CV vs. code reality check (current)

| CV claim | Evidence in the repo | Status |
|---|---|---|
| Idempotent processing, **Redis** request hashing | Redis `SET NX` lease plus SHA-256 canonical hash, and a Mongo backstop | ✅ True |
| **Zero duplicate** transactions | `tests/idempotency.test.js`: 50 concurrent requests → 1 order (Redis up and down); 20 concurrent payment creates → 1 open payment | ✅ Measured. Scope it: per idempotency key / per order |
| HMAC signature verification | `utils/signature.js`, raw-body route, constant time, fail closed; 11 webhook tests | ✅ True |
| Asynchronous **state machines** | `paymentStateMachine.js`: transition table plus compare-and-set | ✅ True |
| **Retry strategies** for out-of-order updates | Webhook response codes, BullMQ backoff with jitter, sweep; tests for stale and duplicate events | ✅ True, if you explain *whose* retries (Q2.5) |
| BullMQ reconciliation across **13 workers** | `benchmark-results/SUMMARY.md`: 1–16 process sweep, 13 = 94% efficiency | ✅ Measured |
| **100% job completion** | 62,999 / 63,000 first-pass (99.998%); the 1 failure is re-queued by the sweep | ⚠️ **Reword.** Use the rewrite in Phase 5 |

---

# PHASE 4: The Interview Gauntlet (10 questions)

For each question: **what they're probing → a strong answer → the red flag to avoid.**

## System Design & Scaling

**Q1. "Your checkout now does 10k orders/sec. Redesign the idempotency layer. Where do keys live, how are they scoped, and what happens when that store fails over?"**
- *Probing:* atomic primitives, scoping, failure semantics.
- *Answer:*
  - **What it does today:** `SET idem:order:{customer}:{key} {processing, hash, token} NX PX 30000`. That's one atomic command, so there's no check-then-act. Keys are scoped per customer, so tenants can't collide.
  - **Lease and fencing:** the 30 s processing lease means a crashed request frees its key. Completion runs a Lua compare-token-then-SET with 24 h retention. Replays return the stored status code and body.
  - **Status codes:** 409 with `Retry-After` while in progress; 422 when the same key arrives with a different payload.
  - **Failover:** Redis replication is asynchronous, so a failover can lose keys. **The guarantee is the partial unique index `{customer_id, idempotency_key}` on orders**: the duplicate insert fails and I replay the existing order. I tested exactly that by deleting the Redis key.
  - **At 10k/s:**
    - Redis Cluster (keys are independent, so they shard trivially).
    - Compact stored responses, and a retention window matched to real retry behaviour.
    - A sharded orders collection whose shard key (`customer_id`) is a prefix of the unique index. Otherwise MongoDB can't enforce the backstop.
- *Red flag:* "I check if the key exists and then insert it."

**Q2. "Razorpay is down for 20 minutes. Walk me through every component during and after the outage."**
- *Answer:*
  - **`createPayment`:** fails with 502. Honest gap: there's no explicit timeout or circuit breaker yet, so slow failures hold sockets. I'd add a timeout and `opossum`, and show a "try again" message in the UI.
  - **`verify`:** the signature check is local, so it still passes. `payments.fetch` fails, so I record `authorized` and let the webhook or reconciliation confirm capture later. Users aren't told their payment failed when it didn't.
  - **Webhooks:** Razorpay retries failed deliveries, so they arrive late, and every one is deduplicated and order-independent.
  - **Reconciliation jobs:**
    - They hit transient errors and back off exponentially from 2 s with 50% jitter. The 5 attempts give a retry budget of about 15–30 s, so **the jobs fail during a 20-minute outage. That's by design.**
    - The job fails, but the payment stays unsettled. Because I use `deduplication` rather than a fixed jobId, the **sweep re-enqueues it** on its next run (every 10 minutes, for payments not checked in the last 5).
    - So the sweep is the long-period retry, and the job's retries handle short blips. The jitter stops every job retrying at the same instant when Razorpay comes back (no thundering herd).
- *Red flag:* not knowing that webhooks are retried, or what your own retry budget is.

**Q3. "Your data doubled twice. Shard this database. Pick shard keys and tell me which queries become scatter-gather."**
- *Answer:* use the table in §3.4. The constraint that drives the choice: **MongoDB only enforces a unique index on a sharded collection if the shard key is its prefix, and never through a hashed index.** My correctness lives in unique indexes, so the shard keys follow from them.
  - **Orders:** `customer_id`. History queries are targeted, and the idempotency index `{customer_id, idempotency_key}` stays enforceable.
  - **Payments:** `order_id`, to keep "one open payment per order" enforceable. Webhook and verify look up by `gateway_order_id`, so that lookup becomes scatter-gather unless I carry `order_id` in the Razorpay order's receipt or notes.
  - **Events:** `payment_id`, with the dedupe key made unique per payment.
  - **The sweep** is scatter-gather by nature, which is fine for a background job.
  - **Hot shards:** ObjectId values grow monotonically, so pre-split the chunks or use zones.
  - **Embedded items** mean an order is one document on one shard, so there are no cross-shard transactions.
- *Red flag:* "shard by `_id`" or "shard by `created_at`".

**Q4. "Webhooks are at-least-once, BullMQ is at-least-once, and the client callback can be replayed. How do you guarantee an order is fulfilled exactly once?"**
- *Answer:*
  - Exactly-once *delivery* is impossible (Two Generals). You get exactly-once **effects** with idempotent consumers, and that's what's implemented:
    1. **A CAS state machine.** `findOneAndUpdate({_id, status: {$in: allowedFrom}}, …)`; only the winner records the event.
    2. **A unique `dedupe_key`** per webhook delivery and per transition, so duplicate events are no-ops.
    3. **An idempotent `syncOrder`** on every call, so the order converges even after a crash.
  - **Evidence:**
    - 10 verify calls plus 10 webhook redeliveries at once → 1 capture event.
    - In the benchmark, 63,000 jobs including SIGKILL runs → 0 duplicate captures.
  - **Next step for side effects outside the DB** (emails, fulfilment): a **transactional outbox**. That needs a replica set for transactions, and the fulfilment consumer deduplicates by order id.
- *Red flag:* "BullMQ guarantees it runs once."

## Implementation Deep-Dive

**Q5. "`/verify` and the `payment.captured` webhook hit two different API replicas in the same millisecond. Trace your code. What's in the database afterwards?"**
- *Answer:* both paths end in `transitionPayment(id, "captured", {gatewayPaymentId})`.
  1. MongoDB applies each `findOneAndUpdate` atomically to a single document. The first matches `status ∈ {created, authorized, failed}` and returns the *before* document, so it **wins**. The second no longer matches (the status is now `captured`), returns null, and **records no event**.
  2. Both run `syncOrder`, whose filter is `payment_status ≠ paid`, so the order flips to paid once.
  3. The webhook also records one `webhook_received` row keyed by event id.
  4. **Final state:** payment captured, order paid, exactly **one `captured` transition event** and one delivery row. The test `verify and webhook racing on one payment` checks exactly this with 10 + 10 concurrent calls.
  - The interleaving that *used* to be dangerous was a late `payment.failed` for attempt 1 racing attempt 2. Now `failed` isn't allowed from `captured`, and it's scoped to its own attempt.
- *Red flag:* "Node is single-threaded, so there's no race." (The race is between *processes*, and between `await` points within one process.)

**Q6. "Why do you need the raw body? What if you HMAC `JSON.stringify(req.body)` instead? What if the secret env var is missing?"**
- *Answer:*
  - HMAC is computed over bytes. Parse-then-stringify doesn't round-trip byte for byte: whitespace, key order, unicode escapes (`é` vs `é`), number formatting (`1.0` → `1`). So valid webhooks would be rejected.
  - I mount `express.raw` **only** on `/webhook`, so the handler gets the exact Buffer, and other routes don't pay for a copy. A test sends the same JSON re-serialised with different whitespace and expects a rejection.
  - **Missing secret:** an empty-key HMAC is computable by anyone, so `getSecret` returns null and the request is refused (fail closed). For webhooks that's a 500, so Razorpay keeps retrying until the secret is configured.
  - **Comparison:** `timingSafeEqual`, because `!==` leaks timing.
  - **Bonus:** explain the injection chain the old code had (§3.2, #16) and how type checks plus fail-closed secrets break it.
- *Red flag:* "Signatures are just to check the data wasn't corrupted."

**Q7. "A payment's reconciliation job failed all 5 attempts yesterday. Today the sweep runs. What happens? Walk me into BullMQ."**
- *Answer:*
  - **Now:** the sweep selects the payment (still unsettled, inside the 24 h window, not checked in the last 5 minutes) and enqueues it with `deduplication: {id: "reconcile:<id>"}`. A deduplication id only blocks while a job with that id is waiting, delayed or active. Yesterday's failed job doesn't count, so a **new job is created**. A regression test covers exactly this.
  - **The old bug (tell it as a story):** with a fixed `jobId` and `removeOnFail: false`, BullMQ's `addStandardJob` Lua script found the existing job key, which was in the failed state, and returned without adding anything. So the payment was **never reconciled again**, while the API said `202 queued`.
  - **Backoff:** `delay × 2^(attempt−1)` with jitter 0.5. Each delay is uniformly random between 50% and 100% of 2, 4, 8 and 16 s.
  - **Stalled jobs:**
    - The worker holds a lock (`lockDuration`, 30 s) and renews it at half that interval.
    - If the process dies, the lock expires, and the stalled check (`stalledInterval`, 30 s) moves the job back to waiting. After `maxStalledCount: 2` it fails, so a poison job can't crash-loop forever.
    - That gives at-least-once execution, so the handler is idempotent.
- *Red flag:* not knowing what your own retry and dedup settings do.

**Q8. "Inside `createPayment`, which lines block the event loop and which yield? What if a 5 MB webhook arrives while 1,000 checkouts are in flight?"**
- *Answer:*
  - **These yield:** `await Order.findById`, the Redis `SET NX`, and `await razorpay.orders.create`. The socket I/O is non-blocking (libuv over epoll/IOCP), and the continuation runs as a microtask when the promise resolves.
  - **These block the main thread:** `JSON.parse`, `crypto.createHmac(...).digest()` (synchronous; fine for KB-sized inputs), Mongoose hydration, and `res.json`.
  - **A 5 MB webhook is rejected with 413 before any of that**, because `express.raw` on that route has `limit: "1mb"`, and JSON routes default to 100 KB. Within the limit, parsing and HMAC take milliseconds of CPU, during which every other request waits (head-of-line blocking).
  - **Mitigations:** body limits, acknowledge fast and process asynchronously, horizontal scaling.
  - Express 5 forwards rejected promises from async handlers to the error middleware, so an unhandled database rejection becomes a 500 instead of a hung request.
- *Red flag:* "await makes it run on another thread."

## Behavioral / Trade-offs

**Q9. "Looking at this project today, what would you rewrite, and why?"**
- *Answer (pick 2–3, ranked by money risk):*
  1. **Money as integer paise.** "Amounts are stored as floating-point rupees. It works because I round at the Razorpay boundary, but money should be integer minor units end to end."
  2. **The ledger in Postgres.** "I made Mongo safe by putting every invariant in one document or one unique index, and that worked. But a payments ledger is relational: transactions, foreign keys and CHECK constraints would give me those guarantees for free, and a transactional outbox would be trivial."
  3. **Auth plus edge validation, then asynchronous webhook processing** with timeouts and a circuit breaker on Razorpay calls.
- **Close with a lesson:** *"Idempotency is an end-to-end property. My server was correct, but my own client generated a new key per click, so retries weren't protected. The key's lifetime must match the user's intent."*
- *Red flag:* "I wouldn't change anything", or "I'd rewrite it in Go" with no reason tied to a failure mode.

**Q10. "Tell me about a bug in your own system that you found by reading your dependencies, not your code."**
- **Situation:** reconciliation for some payments silently stopped, while the API kept returning `202 queued`.
- **Task:** find out why re-enqueues were no-ops.
- **Action:**
  - Traced `queue.add` into BullMQ's `addStandardJob` Lua script. An existing jobId key, in *any* state including failed, short-circuits the add. With deterministic job ids and `removeOnFail: false`, one permanently failed job blocked that payment forever.
  - Also found that the pre-check read fields (`job.finished`, `job.active`) that don't exist on a BullMQ 5 Job, so it never did anything.
- **Result:**
  - Switched to the `deduplication` option, which blocks only while a job is pending, plus 7-day failed-job retention.
  - Classified permanent errors with `UnrecoverableError`.
  - Added a regression test that fails a job permanently and asserts the payment can be enqueued again.
  - Measured afterwards: 63,000 benchmark jobs and 0 duplicate settlements.
- **Lesson:** "Dedup keys and retention policies interact. Read the semantics of the primitive you rely on."

---

# PHASE 5: Your CV Bullets, Line by Line

Interviewers read a CV bullet as a list of claims and probe each one. For each bullet below:
- your original wording
- what each claim maps to in the code now
- the recommended rewrite
- the questions you'll get, with answers

**The ground rule:** never defend a claim the code doesn't support. Every claim below now has a test or a measurement behind it. If you've already sent a CV with the old wording, correct the record yourself if asked: *"To be precise about that bullet…"*. Correcting yourself reads as rigour; getting caught reads as fabrication.

## Bullet 1: Idempotency

> **Original:** *"Designed idempotent payment processing engine using Node.js/Express.js, leveraging Redis request hashing to guarantee zero duplicate transactions"*

### What each claim maps to now

| Claim | Where it lives | Evidence |
|---|---|---|
| "idempotent **payment** processing" | Orders: `Idempotency-Key` middleware. Payments: the order id is the natural key (Redis lock, reuse of an open payment, partial unique index) | 20 concurrent `createPayment` → 1 Razorpay call, 1 open payment (1×201, 19×409) |
| "**Redis** request hashing" | [idempotency.middleware.js](backend/middlewares/idempotency.middleware.js) hashes the canonical payload (SHA-256); [idempotencyStore.js](backend/services/idempotencyStore.js) does `SET NX PX` with an owner token and Lua fencing | Replay test; 422 on a payload mismatch |
| "**guarantee zero** duplicate transactions" | Redis is the fast path; the guarantee is the Mongo partial unique index `{customer_id, idempotency_key}` and the single-document order insert | 50 concurrent same-key requests → **1 order** (1×201, 49×409). Redis **down**: 1 order, 49 replayed by the backstop. Backstop test after deleting the Redis key |
| "engine" | Middleware + store + controller + indexes + frontend key handling | Fine if you can explain the design end to end |

### Recommended rewrite
*"Designed idempotent order and payment APIs in Node.js/Express using Redis `SET NX` request locks with SHA-256 canonical payload hashing and a MongoDB uniqueness backstop; verified zero duplicate orders under 50-way concurrent retries, with Redis up and down."*

(The original is defensible now if you scope "zero duplicate transactions" as *per idempotency key and per order*. The rewrite says how, and it's measured.)

### Questions & answers

**Q1.1 "Walk me through how the Redis request hashing works, from the moment a request arrives."**
1. "The client sends an `Idempotency-Key`: a UUID generated once per checkout intent."
2. "The middleware validates the key and the customer id, then canonicalises the body: only `customer_id` and `products`, products sorted by `product_id`, types coerced. It hashes that with SHA-256."
3. "Then it runs `SET idem:order:{customer}:{key} {state: processing, hash, token} NX PX 30000`. `NX` makes 'create if absent' one atomic operation, so two concurrent requests can't both win."
4. "The winner runs the controller. On success, a Lua script checks it still owns the key (by token) and replaces the value with the final status code and body for 24 hours."
5. "A loser gets the replayed response, a 409 with `Retry-After` if the first request is still processing, or a 422 if the same key came with a different payload."

**Q1.2 "You wrote 'guarantee zero duplicate transactions'. Duplicate *what*, and how did you measure zero?"**
- "Scoped precisely: for a given customer and key, at most one order; and for a given order, at most one open payment."
- "I measured it with integration tests:
  - 50 identical requests fired in parallel with `Promise.all` give exactly one order document: one 201 and 49 409s.
  - I ran the same test with Redis stopped: still one order, the other 49 replayed by the MongoDB backstop.
  - 20 parallel payment creations call Razorpay once."
- "It doesn't protect against a client that generates a new key per attempt. That's why the key is generated per checkout intent."

**Q1.3 "Why hash the request at all? The key already identifies it."**
- "The key identifies the *intent*; the hash detects **key misuse**. A buggy client could reuse a key for a different cart. Without the hash I'd silently return the old order for the new cart. With it, I reject with 422."
- "I canonicalise before hashing because `JSON.stringify` output depends on key insertion order and array order."
- "I hash only the business fields, so harmless extras don't cause false conflicts."
- "The hash is also stored on the order (`request_hash`), so the Mongo backstop can make the same 422 decision when Redis has lost the key."

**Q1.4 "Why SHA-256 and not MD5 or a plain string compare?"**
- "I need a fixed-size fingerprint of an arbitrarily large payload, so storage and comparison are O(1). SHA-256 is collision-resistant."
- "MD5 has known collision attacks, and since the client controls the payload, that matters."
- "This isn't a security boundary like HMAC (there's no secret). It's an integrity fingerprint."

**Q1.5 "Redis is in-memory. The primary fails over and the replica hasn't received your key yet. What happens?"**
- "Redis replication is asynchronous, so the key can be lost. A retry then wins `SET NX` and runs the controller again."
- "But `Order.create` hits the partial unique index `{customer_id, idempotency_key}`, gets E11000, loads the existing order and checks its stored `request_hash`. It replays the order with `Idempotent-Replayed: true`, or returns 422 if the payload differs."
- "So Redis is the **fast path, not the guarantee**. I test this directly by deleting the Redis key between two requests."
- "`WAIT` or AOF `appendfsync always` narrow the window, but they cost latency and still aren't a guarantee."
- *This answer separates senior from junior. Practise it.*

**Q1.6 "Two identical requests arrive within 1 ms. Step through it."**
- "Redis executes commands one at a time, so exactly one `SET NX` returns OK. The other gets nil, reads the record, sees `processing` with a matching hash, and returns 409 with `Retry-After: 1`. The client retries and gets the replayed 201."
- "There's a small edge case: the key can expire between the failed SET and the GET. The store retries the pair up to 3 times."
- **The old version** (know it for the 'what did you fix' question): `findOne` → null twice, `save()` twice, the unique index rejects one with E11000, and the catch turned it into a **500**.

**Q1.7 "The first request crashes halfway through. The client retries. What happens?"**
- "The processing value has a **30-second lease**, not 24 hours. If the process dies, the lease expires, and the retry wins `SET NX`."
- "If the crash happened *after* the order insert, the retry's insert hits the Mongo unique index and replays the existing order. Nothing is duplicated."
- "If it crashed *before* the insert, the retry simply creates the order."
- "Either way there's exactly one order, and a crash doesn't block the key for 24 hours."

**Q1.8 "What if a request takes longer than the 30-second lease?"**
- "A retry can acquire the key while the first request is still running. Both reach `Order.create`; one wins and the other gets E11000 and replays the winner's order."
- "The slow request's `completeIdempotency` is **fenced**: the Lua script compares its owner token with the token in Redis, sees a newer owner, and doesn't overwrite. Same for release: the token check stops a stale request from deleting the newer owner's key."
- **Terms:** *lease plus fencing token.*

**Q1.9 "Who generates the key? When does it change?"**
- "The client, with `crypto.randomUUID()`, once when the user commits to a checkout. It's reused for every retry of that intent: timeouts, network errors, double-clicks. It's reset after success or when the customer, product or quantity changes."
- "My first version generated it inside the submit handler, which made every retry look new and bypassed the server's protection. That taught me idempotency is an end-to-end property."

**Q1.10 "Why a 30-second lease and a 24-hour retention?"**
- "**30 s** is longer than any healthy order request (a few database calls), but short enough that a crash frees the key quickly."
- "**24 h** is the retry window. Clients and gateways retry over minutes to hours, and Stripe keeps keys for 24 hours."
- "At 10k orders/sec, 24 hours of keys is hundreds of GB, so I'd store a compact response and use Redis Cluster. The Mongo backstop means a key expiring early only costs a replay from Mongo, never a duplicate."

**Q1.11 "Why Redis instead of just the database's unique index?"**
- "The DB-only version cost about 3 extra round trips per order (find, insert, update), needed E11000 handling for its race anyway, and created TTL-deletion write load."
- "Redis gives one atomic round trip with native expiry, and it lets me answer 409 'in progress' without touching Mongo."
- "The price is weaker durability, which is exactly why the DB constraint stays as the backstop. Fast path plus correctness backstop."

**Q1.12 "Redis is completely down. Do orders stop?"**
- "No. The request-path Redis client is configured to **fail fast**: `enableOfflineQueue: false` and a 500 ms command timeout. When Redis is unavailable, the middleware continues in degraded mode, and the unique index alone prevents duplicates. I lose the 409 'in progress' response, and concurrent requests do redundant work, but there are still no duplicates."
- "The BullMQ client deliberately uses different settings (`maxRetriesPerRequest: null`, queue forever), because a worker should wait for Redis, but a checkout shouldn't hang."
- "Tested: 50 concurrent requests with Redis down → 1 order."

**Q1.13 "Is *payment* creation idempotent? What if the user double-clicks Pay?"**
- "Yes. The order id is the natural idempotency key:
  1. A short Redis lock `lock:payment-create:{orderId}` serialises concurrent calls, and losers get a 409.
  2. If an open (`created`) payment already exists, I return it instead of calling Razorpay.
  3. The partial unique index `{order_id}` where `status: "created"` is the backstop. On E11000 I return the winning payment."
- "Measured: 20 concurrent creations → 1 Razorpay call."
- "With Redis down, the index still allows only one stored payment. The redundant Razorpay orders expire unpaid, which is harmless because the amount is fixed on each order and the customer only ever sees one."

---

## Bullet 2: Webhooks, HMAC, state machine

> **Original:** *"Integrated Razorpay webhooks with HMAC signature verification, handling asynchronous state machines and retry strategies for out-of-order updates"*

### What each claim maps to now

| Claim | Where it lives | Evidence |
|---|---|---|
| "Razorpay webhooks with HMAC signature verification" | `express.raw` only on `/webhook` ([app.js](backend/app.js)); [signature.js](backend/utils/signature.js): fail-closed `getSecret`, `timingSafeEqual` after a 64-hex check. Verify also type-checks ids and confirms status and amount with `payments.fetch` | Tests: missing, malformed, wrong-secret, tampered and **re-serialised** signatures rejected; fail-closed when no secret is set; NoSQL operator rejected |
| "asynchronous state machines" | [paymentStateMachine.js](backend/services/paymentStateMachine.js): a transition table with compare-and-set via `findOneAndUpdate`, shared by verify, webhook and worker | **10 verify calls + 10 webhook redeliveries at once → 1 capture event, 1 delivery record, order paid** |
| "retry strategies" | Webhook response codes (2xx stop / 5xx redeliver / 4xx reject); BullMQ backoff with jitter; the sweep as the long-period retry | Redelivery test; reconciliation retry tests |
| "out-of-order updates" | Allowed-from states (nothing leaves `captured` except `refunded`), attempt-scoped failures, `dedupe_key` per delivery, idempotent `syncOrder` | Tests: failed or authorized after captured don't regress; failed-then-successful attempt; stale failure vs a newer authorized attempt; crash repair |

### Recommended rewrite
*"Integrated Razorpay webhooks with constant-time HMAC-SHA256 verification over raw request bodies; modelled payments as a finite-state machine with atomic compare-and-set transitions and event-id deduplication, making duplicate and out-of-order deliveries idempotent (verified: 20 concurrent verify/webhook calls → exactly one capture)."*

### The state machine (draw this on the whiteboard)

```
                ┌─────────────── failed ◀────────────┐   (same attempt only)
                │   new attempt    │                 │
                ▼                  ▼                 │
 created ──▶ authorized ──────▶ captured ──▶ refunded
    │                              ▲
    └──────────────────────────────┘  (auto-capture skips authorized)

 Rule: UPDATE … WHERE status ∈ allowedFrom(to)   ← one atomic compare-and-set
 captured never goes back to created / authorized / failed  ⇒  late events can't regress state
```

### Questions & answers

**Q2.1 "Explain HMAC verification end to end. Why HMAC and not just a SHA-256 of the body?"**
- "Razorpay and I share a webhook secret. Razorpay sends `X-Razorpay-Signature = HMAC-SHA256(secret, raw_body)`. I recompute it over the exact raw bytes and compare in constant time."
- "A plain SHA-256 proves nothing, because anyone can compute it. HMAC proves the sender knows the secret (**authenticity**) and that the body wasn't modified (**integrity**)."
- "HMAC's nested construction also prevents the length-extension attacks that a naive `SHA256(secret + body)` is open to."
- "The checkout callback uses a different message (`order_id|payment_id`) and the key secret. The two secrets are separate on purpose."

**Q2.2 "Why the raw body? Why constant time? What if the secret env var is missing?"**
- "Parse-then-stringify doesn't round-trip byte for byte, so I mount `express.raw` on the webhook route only and HMAC the Buffer. I have a test that re-serialises the same JSON with different whitespace and expects a rejection."
- "Constant time because `!==` returns at the first differing character, which leaks timing. I check the format (64 hex characters), decode, compare lengths, then call `crypto.timingSafeEqual`."
- "A missing secret **fails closed**: the request is refused, and startup prints a warning. The old code fell back to `""`, which made signatures forgeable by anyone."

**Q2.3 "Draw your payment state machine. Which transitions are legal, and how are they enforced?"**
- Draw the diagram above.
- "Each target state lists its allowed from-states, and `transitionPayment` runs **one** `findOneAndUpdate` with `status: {$in: allowedFrom}` in the filter. MongoDB applies that atomically to one document, so under any concurrency exactly one caller moves the state, and an illegal transition is a no-op. Only the winner records the transition event."
- "`failed → captured` and `failed → authorized` are legal because one Razorpay order can have several attempts. `refunded` is only reachable from `captured`."

**Q2.4 "What does 'out-of-order updates' mean concretely? Give an example and show how your code handles it."**
- "Webhooks aren't delivered in order: each delivery is independent, and retries reorder them."
- "Example 1: attempt 1's `payment.failed` is retried and arrives *after* attempt 2's `payment.captured`. `failed` isn't allowed from `captured`, so it's recorded in the audit log and nothing changes."
- "Example 2, subtler: attempt 2 is `authorized` when attempt 1's late failure arrives. `failed` *is* allowed from `authorized`, so I scope failures to their attempt: the update only applies if `gateway_payment_id` is null or matches. Different attempt, so no change."
- "The principle is **state precedence over arrival order**. I don't trust timestamps across attempts, and reconciliation re-fetches the authoritative state from Razorpay anyway."

**Q2.5 "What retry strategies? Whose retries?"**
"Three layers:"
- **Inbound (Razorpay's retries):** "my response code *is* the strategy.
  - 2xx for processed, duplicate or deliberately ignored events, so Razorpay stops.
  - 5xx for our own failures (database down, secret missing), so it redelivers.
  - 4xx for bad signatures or malformed bodies."
- **Reconciliation retries (BullMQ):** "exponential backoff from 2 s with 50% jitter, 5 attempts, and only for transient errors. Deterministic ones fail immediately with `UnrecoverableError`."
- **The sweep:** "every 10 minutes it re-enqueues payments that are still unsettled, which covers lost webhooks and jobs that exhausted their retries."
- "Because every layer retries, every layer is idempotent: CAS transitions plus `dedupe_key`."

*Trap to be ready for:* "You return 200 when the payment isn't found. What if the webhook arrives before your Payment row is committed?"
- "In my flow the Payment is saved before the client even gets the Razorpay order id, so it can't happen here. But it's an assumption, and it's on my open-gaps list."
- "The safer design is to persist every verified event first and process it asynchronously, or to return 5xx for 'not found' within a grace period so Razorpay redelivers."

**Q2.6 "Razorpay delivers the same webhook twice. What happens?"**
- "Both deliveries carry the same `x-razorpay-event-id`. The first inserts a `webhook_received` row with `dedupe_key: webhook:<id>`. The second hits the unique index (E11000), which `recordEvent` treats as 'already recorded'."
- "I still run the transition on the duplicate. It's a no-op if the state is already there, but if the first delivery crashed after recording and before transitioning, the redelivery **repairs** it."
- "The response is 200 with `duplicate: true`."
- "Tested: 3 redeliveries → 1 delivery row, 1 capture event."

**Q2.7 "An attacker captures a legitimate webhook and replays it a week later. Does your signature check stop it?"**
- "No. The signature is still valid, and Razorpay's webhook signature has no timestamp I could check for freshness."
- "But the replay is a no-op: same event id, so deduplicated, and the state transition is already applied."
- "The general principle: when you can't prevent replays, make them harmless."

**Q2.8 "Why do you need both the client `/verify` call *and* the webhook?"**
- "Different failure modes. The client callback is instant, good for the user, but unreliable: the tab can close. The webhook is server-to-server and retried, so reliable, but asynchronous."
- "Reconciliation is the third layer, for when both are lost."
- "All three go through the same transition function, so it doesn't matter which arrives first."
- "Verify also checks Razorpay's API, because a signature proves authenticity, not capture."

**Q2.9 "Two of those paths hit the same payment simultaneously. Is your state machine safe?"**
- "Yes, by construction: the compare-and-set means one winner, one event, and the order converges through an idempotent `syncOrder`."
- "My test fires 10 verify calls and 10 webhook redeliveries at the same payment with `Promise.all`. The result is exactly 1 capture event, 1 delivery record, and the order paid."
- "The original code did read-modify-write in three places and double-inserted events. That's the bug this design fixes."

**Q2.10 "Why does `syncOrder` run even when the transition didn't apply?"**
- "Self-healing. Payment and order are two documents, and without transactions a crash can land between them: payment captured, order still pending."
- "If only the winner synced the order, that state would be permanent. Because every caller syncs, idempotently (`payment_status ≠ paid → paid`), the next redelivery, verify retry or reconciliation repairs it."
- "I have a test that sets up exactly that crashed state."

**Q2.11 "Your webhook handler takes 8 seconds under load. What happens?"**
- "The gateway times out the delivery, counts it as failed, and retries. With my deduplication the retries are harmless, but they're wasted load, and under pressure that snowballs."
- "Today the handler is fast (an HMAC, two indexed lookups, one insert, one CAS), but the production fix is to verify, persist the raw event, return 200 within milliseconds, and process from a queue."

**Q2.12 "Verify can't reach Razorpay. What do you do?"**
- "The signature still proves Razorpay authorised that payment for that order, so I record `authorized`, not captured, and tell the client confirmation is pending."
- "The webhook or reconciliation moves it to captured later."
- "When the fetch *does* succeed, I also check that the payment's `order_id` and amount match. A valid signature for a different amount is rejected."

**Q2.13 "How did you test webhooks?"**
- "In the integration tests I compute the HMAC myself with a test secret and send signed payloads to the real Express app on an ephemeral port. That covers 11 cases: valid capture; every signature failure, including re-serialised bodies; fail-closed; redelivery; failed-after-captured; multi-attempt; stale failure; crash repair; the concurrent race; authorized-then-captured; and verify rejections."
- "Razorpay's client is stubbed through a test seam (`setRazorpayClient`)."
- "For manual end-to-end testing: Razorpay test mode with a tunnel (ngrok) to localhost."

---

## Bullet 3: BullMQ reconciliation

> **Original:** *"Leveraged Redis with BullMQ to asynchronously process payment reconciliation jobs across 13 workers, with 100% job completion in benchmark tests"*

### What each claim maps to now

| Claim | Where it lives | Evidence |
|---|---|---|
| "Redis with BullMQ … asynchronously process payment reconciliation jobs" | [reconciliationQueue.js](backend/services/reconciliationQueue.js), [reconciliationHandler.js](backend/services/reconciliationHandler.js), [gateway.js](backend/services/gateway.js) (real `orders.fetchPayments`), [reconciliationSweep.js](backend/services/reconciliationSweep.js), [worker.js](backend/worker.js) | 11 tests in [reconciliation.test.js](backend/tests/reconciliation.test.js), including a **real SIGKILL** of a worker process, recovered by another process about 2.5 s later and captured exactly once |
| "**13 workers**" | 13 separate `worker.js` processes × concurrency 5 = 65 concurrent jobs | [SUMMARY.md](backend/benchmark-results/SUMMARY.md): sweep of 1–16 processes, 3 runs each. 13 is the measured knee |
| "**100% job completion**" | — | **62,999 / 63,000** (99.998%). The one failure exhausted 5 attempts on injected timeouts (~0.63 expected) and is re-queued by the sweep. **Reword it** |

### The benchmark (know this table)

**Setup:**
- 3,000 pre-loaded payments per run, drained by the real `worker.js` processes.
- Simulated Razorpay call: 100–150 ms latency, **10% injected transient failures**.
- 5 jobs in flight per process, 3 runs per row.
- One laptop (Core Ultra 5 125H, 18 threads) also running MongoDB and Redis.

| Worker processes | Steady-state jobs/s (median) | Scaling efficiency | p95 ms |
|---|---|---|---|
| 1 | 31.5 | 100% | 171 |
| 2 | 63.1 | 100% | 171 |
| 4 | 125.2 | 99% | 172 |
| 8 | 248.4 | 99% | 174 |
| **13** | **382.9** | **94%** | **200** |
| 16 | 415.2 | 82% | 287 |
| 13 + one SIGKILLed mid-run | 364.3 | 89% | 213 |

**Results:**
- **0 duplicate captures** in all 21 runs.
- 5 stalled jobs recovered in each kill run.
- About 300 jobs retried per run, as the 10% failure rate predicts.

**Caveat to volunteer:**
- In 2 of 21 runs, a worker process crashed on Windows **during startup** (exit `0xC0000409`), before taking any job, so no work was lost, and the run was repeated.
- It didn't reproduce in 104 isolated starts. The suspect is BullMQ's optional native `msgpackr-extract` addon, but that's unconfirmed.

### Recommended rewrite
*"Built a BullMQ/Redis payment reconciliation pipeline (exponential backoff with jitter, transient/permanent error classification, deduplicated jobs, stalled-job recovery); scaled near-linearly to 13 worker processes at ~380 jobs/s (94% efficiency) with zero duplicate settlements under 10% injected gateway failures and SIGKILLed workers."*

Drop "100% job completion". It invites "100% of what?", and the honest figure (99.998% on the first pass, the rest re-queued by the sweep) makes a better story when asked.

### Questions & answers

**Q3.1 "Why 13 workers? Why not 12 or 16?"**
- "I measured it. I swept 1 to 16 worker processes, 3 runs each, against a fixed backlog with realistic gateway latency and injected failures."
- "Throughput was linear up to 8, 94% efficient at 13, and only 82% at 16, where p95 latency jumped 44% for 8% more throughput. That's where the workers started competing with MongoDB and Redis for the same CPUs, so 13 was the knee on that machine."
- "In production I'd size by Razorpay's rate limit and database write capacity, not by CPU."
- *Red flag:* "That's what I configured." The follow-up is "based on what?"

**Q3.2 "Are those 13 processes, or one process with concurrency 13? What's the difference?"**
- "13 separate OS processes, each a BullMQ `Worker` with `concurrency: 5`, so 65 jobs in flight."
- "Concurrency runs N jobs on one event loop, which is ideal for I/O-bound work. Processes add CPU parallelism and **fault isolation**: I SIGKILL one mid-run and the other 12 carry on while its jobs are recovered."
- "My first benchmark ran 3 `Worker` objects inside one process. That's concurrency, not horizontal scaling, and I rebuilt the harness to spawn real processes."

**Q3.3 "100% completion is the minimum I'd expect from a queue. What did your benchmark actually prove?"**
- "Completion alone proves nothing on the happy path; it only means something under faults."
- "I injected transient failures into 10% of gateway calls and SIGKILLed a worker process mid-run. Every job either completed or failed visibly: 62,999 of 63,000 completed."
- "The one failure exhausted its 5 attempts. With a 10% failure rate, the probability is 0.1⁵ = 10⁻⁵ per job, so about 0.63 were expected across 63,000. Its payment stays unsettled, so the sweep re-queues it."
- "The real claim is **zero duplicate settlements**: no payment got two capture events across retries and stalled-job re-runs, because the handler is idempotent."

**Q3.4 "How does BullMQ make sure two of your 13 workers don't process the same job?"**
- "Moving a job from `wait` to `active` is a single atomic Lua script in Redis, so only one worker gets it."
- "That worker holds a **lock** (a token with `lockDuration`, 30 s) and renews it while processing. Completing or failing the job requires the matching token, so a worker whose lock expired can't overwrite the result."
- "The guarantee is still at-least-once. A stalled job can run twice, which is why the handler is idempotent."

**Q3.5 "A worker gets `kill -9` mid-job. Walk me through recovery."**
- "It stops renewing the lock, so the lock expires. The stalled-job checker runs every `stalledInterval`, finds the active job with no lock, and moves it back to `wait`. Another worker picks it up."
- "After `maxStalledCount` (2) it's failed, so a job that keeps crashing workers can't loop forever."
- "I test this for real: the test spawns a worker *process*, SIGKILLs it while a job is active, and a second process recovers the job about 2.5 s later (with a 2 s lock in the test). The payment ends up captured with exactly one capture event."
- "`worker.close()` would *not* test this: it's a graceful shutdown that waits for active jobs. My original test used it, which is why I rewrote it."

**Q3.6 "Describe your retry policy. Is it right?"**
- "5 attempts, exponential backoff from 2 s with 50% jitter. Each retry waits a random 50–100% of 2, 4, 8 and 16 s, about 15–30 s in total."
- "The jitter stops a gateway outage from making every job retry at the same instant (a thundering herd)."
- "**Errors are classified.** Network errors, 429 and 5xx are retryable. Other 4xx, a missing payment, and real discrepancies throw `UnrecoverableError` and fail at once, with no wasted retries."
- "For outages longer than 30 s, the job fails, but the sweep re-enqueues the payment every 10 minutes. The job's retries handle short blips; the sweep handles long outages."

**Q3.7 "How do you prevent the same payment from being enqueued twice?"**
- "BullMQ's `deduplication: {id: 'reconcile:<paymentId>'}`: while a job with that id is waiting, delayed or active, another add is a no-op. Once it completes or fails, the payment can be enqueued again."
- "My original design used a fixed `jobId` plus `removeOnFail: false`. I traced BullMQ's `addStandardJob` Lua script and found that an existing jobId in *any* state, including failed, blocks the add. So after one permanent failure, a payment could never be reconciled again, while the API said `202 queued`."
- "A regression test now fails a job permanently and re-enqueues it." (This is Q10 in Phase 4: tell it as a story.)

**Q3.8 "What does your reconciliation job actually do? Show me the Razorpay call."**
- "`orders.fetchPayments(gateway_order_id)` returns every attempt on the Razorpay order. I reduce them to one outcome: any captured, then any authorized, then all failed (the latest one), then none, meaning the customer never paid."
- "Then I compare with local state:
  - If Razorpay is ahead (captured, but our webhook was lost), apply it through the **same state machine** as verify and the webhook.
  - If the amount differs, or we say captured and Razorpay doesn't, that's a **discrepancy**: one deduplicated `reconciliation_failed` event and an `UnrecoverableError`, because that needs a human, not a retry."
- "The benchmark uses a simulated gateway (`RECONCILIATION_GATEWAY=simulated`) so I could inject latency and failures without hitting Razorpay's rate limits. Everything else in that path is the production code."

**Q3.9 "Why async reconciliation at all? Why not reconcile inside the request, or with a cron script?"**
- "Inside the request couples user latency to Razorpay's availability."
- "A cron script has no per-payment retries, no backoff, no crash recovery and no dedup, and it processes everything serially."
- "A queue gives per-item retry and isolation, horizontal scaling, and visibility into backlog and failures."
- "The sweep that *finds* stale payments is itself a BullMQ job scheduler (`upsertJobScheduler`), stored in Redis, so there's exactly one schedule however many processes run. My first version was a `setInterval` in every API replica."

**Q3.10 "Where's the bottleneck in your benchmark, and how do you know?"**
- "**Up to 8 processes:** the simulated gateway latency. Throughput ≈ slots ÷ latency: 5 slots ÷ ~145 ms ≈ 34 jobs/s per process, and I measured 31.5. That's why scaling is linear."
- "**Past 13:** CPU contention on one laptop between 16 Node processes, MongoDB and Redis. The evidence is that p95 processing time rose from 174 to 287 ms while the gateway latency stayed fixed, so the extra time is spent waiting for CPU and database."
- "My *first* benchmark was producer-bound: it created each customer, order and payment serially before enqueueing (~17 ms per job), so throughput was ~59 jobs/s whether I ran 1 or 3 workers. I fixed the harness to pre-load the backlog and pause the queue until every worker was ready."
- "I also report **steady-state** throughput (the jobs between the 10% and 90% marks), because overall throughput includes worker warm-up and the tail of jobs waiting on retry delays."

**Q3.11 "How would you monitor this in production?"**
- **Metrics:** queue depth (`waiting`); **age of the oldest waiting job** (the clearest early warning); failed-job rate; retries per job; a processing-time histogram (p50/p95/p99); and the business metric, **the number of payments unsettled for more than X minutes**.
- **Alerts:** on oldest-job age, failure rate, and any `reconciliation_failed` event, since those need a human.
- **Tools:** Bull Board or a Prometheus exporter for dashboards.

**Q3.12 "Does job order matter? Does BullMQ preserve it across 13 workers?"**
- "One queue hands out jobs in FIFO order, but with parallel workers they *finish* in any order."
- "That's fine here: each job is independent and keyed to one payment, and deduplication means a payment never has two jobs in flight."
- "Correctness comes from the state machine's precedence rules, not from processing order."

**Q3.13 "How do you know there were zero duplicates, and not just that you didn't notice any?"**
- "After every run the benchmark runs an aggregation over `paymentevents`: group `captured` events by `payment_id` and count the groups with more than one. That number is 0 in all 21 runs, including the three where a worker was SIGKILLed with jobs in flight."
- "It also records the number of captured payments and paid orders, so I can confirm they're equal."

---

## Phase 5 summary

| Bullet | Status | Proof to quote | Change on the CV |
|---|---|---|---|
| 1. Idempotency | ✅ True and measured | 50 concurrent same-key requests → 1 order (Redis up **and** down); 20 concurrent payment creates → 1 Razorpay call | Optional: use the rewrite (adds "MongoDB backstop" and the 50-way test) |
| 2. Webhooks | ✅ True and measured | 10 verify + 10 webhook redeliveries → 1 capture; stale and duplicate events can't regress state | Optional: use the rewrite (adds "compare-and-set" and "event-id deduplication") |
| 3. BullMQ | ✅ True and measured, except "100%" | 13 processes = 94% efficiency at ~383 jobs/s; 0 duplicates across 63,000 jobs and SIGKILL runs | **Replace "100% job completion"** with the rewrite |

---

## Appendix A: What to fix next (highest value per hour)

| # | Fix | Effort | Closes |
|---|---|---|---|
| 1 | Auth: JWT, `customer_id` from the token, ownership checks, admin-only `/reconcile`, rate limiting | 2–3 h | Gap A (the first thing a security-minded interviewer asks) |
| 2 | Money as integer paise end to end | 1–2 h | Gap B, Q9 |
| 3 | Timeout plus circuit breaker on Razorpay calls | 1 h | Gap C, Q2 |
| 4 | Webhook: persist, acknowledge, process from a queue; 5xx for "payment not found yet" | 2 h | Gaps D and E, Q2.11 |
| 5 | Catch E11000 in customer creation → 409; redact PII; don't leak `rzpError.message` | 30 min | Gaps F and H |
| 6 | Map `refund.processed` → `refunded` | 30 min | Gap G |
| 7 | API graceful shutdown, Mongo connection retry, structured logs and metrics | 1–2 h | Gap I, Q3.11 |
| 8 | Replica set + `w: majority`; then a transactional outbox for side effects | half a day | Q4 |

## Appendix B: Vocabulary to use naturally
Idempotency key · canonicalisation · TOCTOU / check-then-act · unique index as lock · partial unique index · lease · fencing token · compare-and-set · optimistic concurrency control · finite-state machine · state precedence over arrival order · at-least-once delivery · exactly-once *effects* · idempotent consumer · self-healing / convergent state · transactional outbox · dual-write problem · single-document atomicity · claim-check pattern · dead-letter queue · transient vs permanent failure · exponential backoff with jitter · thundering herd · stalled-job recovery · fail-fast vs offline queue · degraded mode · circuit breaker · bulkhead · head-of-line blocking · Little's law · steady-state throughput · scaling efficiency / knee of the curve · minor units (paise) · HMAC · constant-time comparison · fail-closed · IDOR · NoSQL operator injection · hashed shard key · scatter-gather · hot shard · replica set · write concern `majority`.

## Appendix C: Numbers to memorise and how to reproduce them

**Numbers:**

| Claim | Number | Source |
|---|---|---|
| Concurrent same-key orders | 50 → 1 order (1×201, 49×409) | `npm run test:idempotency` |
| Same, Redis down | 50 → 1 order (49 replayed by the backstop) | Measured with Redis stopped |
| Concurrent payment creation | 20 → 1 Razorpay call, 1 open payment | `npm run test:idempotency` |
| Verify/webhook race | 10 + 10 → 1 capture event, 1 delivery record | `npm run test:webhooks` |
| SIGKILL recovery | Another process recovers the job about 2.5 s later, 1 capture | `npm run test:reconciliation` |
| Reconciliation throughput | 13 processes: 382.9 jobs/s steady state, 94% efficiency, p95 200 ms | `npm run benchmark:sweep` (about 12 minutes) |
| Completion | 62,999 / 63,000 (99.998%); 0 duplicate captures | `benchmark-results/SUMMARY.md` |
| Test suite | 29 integration tests, passing 3 runs in a row | `npm run test:integration` |
| Retry policy | 5 attempts; 2 s base; ×2; 50% jitter → ~15–30 s; sweep every 10 min | `reconciliationQueue.js`, `worker.js` |
| Leases | Idempotency processing lease 30 s; retention 24 h; Redis command timeout 500 ms | `idempotencyStore.js`, `config/redis.js` |

**Commands for a live demo:**
- Run the tests (needs MongoDB and Redis running): `cd backend && npm run test:integration`
- Run the API and the worker, each in its own terminal: `npm start` and `npm run worker`
- Re-run the benchmark: `npm run benchmark:sweep`

**Environment:**
- Reconciliation calls the real Razorpay API unless `RECONCILIATION_GATEWAY=simulated` is set.
- The tests and benchmark use their own databases (`payment_gateway_test`, `payment_gateway_bench`).
