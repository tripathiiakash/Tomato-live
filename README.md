# Tomato Live

A single-city dispatch API. Follow a paid order from a kitchen to a rider, watch its ETA change and ask what is holding it up.

## Run locally

Use Node 24.24 or compatible Node 24 with node:sqlite and R*Tree. Run these commands from this directory.

~~~sh
npm ci --ignore-scripts
npm test
npm run test:recovery
node simulator-fault-test.js
sh bench.sh 200
sh bench.sh 300
~~~

The shell harness uses a disposable database and port 3197. On Windows use Git Bash for sh. For an interactive run, copy .env.example to .env, set EVAL_ENABLED=true and generate two different values locally with the following command, once per secret.

~~~sh
node -p "require('node:crypto').randomBytes(32).toString('hex')"
~~~

Start with node --env-file=.env server.js. Open http://localhost:3000/docs/ for Swagger UI or /openapi.json for the contract. In a second terminal run node --env-file=.env demo.js against a fresh server. It signs a mock payment, listens over SSE, prints real tool results and delivers. Demo and simulator assume isolated data because riders are city-wide. Do not publish tokens, logs containing coordinates or the database. Generate a private short-lived admin token with node --env-file=.env admin.js.

## Architecture

~~~mermaid
flowchart TD
  Client --> API[Express with JWT and Zod]
  Provider --> HMAC[Raw payment verification]
  HMAC --> DB[(SQLite WAL)]
  API --> DB
  DB --> Jobs[Durable READY jobs]
  Jobs --> Worker[100 ms dispatch poll]
  Worker --> Geo[R-tree and exact distance]
  Geo --> Offers[Expiring offers]
  Offers --> DB
  API --> SSE[Order event stream]
  API --> Router[Authorized Gemini tool selection or local fallback]
  Router --> Read[Authorized tracking or delay tool]
  Read --> DB
~~~

## Contract decisions

Use JSON and Authorization Bearer with the applicable actor token. All routes below start with /api. Success uses 200. Failures contain error.code. Use the precise keys below where the challenge leaves the input unspecified.

- POST /eval/actors with {"riders":2,"restaurants":1,"customers":1,"near":{"lat":25.24,"lng":86.98},"rider_capacity":2}. Tokens last 24 hours. Actors start at near with riders online.
- POST /orders as customer with header Idempotency-Key and {"restaurant_id":"…","total":100,"delivery_location":{"lat":25.25,"lng":86.98}}. Delivery defaults to actor location. Total is a mock quoted amount. No catalog. Use the same numeric units for payment. Same customer/key and payload returns current order, changed payload conflicts.
- POST /payments/webhook with {"id":"unique-event","type":"payment.succeeded","data":{"order_id":"…","amount":100}}. See client.js pay for raw serialization and X-Signature. A five-minute freshness window, signature, amount and unique event/order checks protect the mock flow. Replays return 409. Payment unlocks restaurant acceptance.
- POST /orders/:id/status with {"status":"ACCEPTED"}, then READY as owning restaurant. Customer and restaurant may cancel through ACCEPTED with CANCELLED. Admin can also cancel READY or advance legal stages. No refunds in this simulation.
- POST /riders/:id/location with {"lat":25.24,"lng":86.98} every five seconds. GET /riders/:id/offers and POST /riders/:id/offers/:offerId/accept with {} as that rider. Assigned rider marks PICKED_UP then DELIVERED. Delivery frees capacity.
- GET /orders/:id for participants or admin. GET /orders/:id/track as customer or admin. Use a streaming fetch with bearer headers. Read event update on connect, changes and each 10 seconds. Reconnect for latest state. No historical replay. ETA uses straight-line distance at 6 m/s plus 60 seconds for pickup, null if no current fix or closed.
- POST /support/ask as customer or admin with {"order_id":"…","question":"why is it late?"}. GET /ops/delays as admin for up to 500 open orders. Labels describe observed stages, not inferred traffic or a measured SLA breach.
- Per-route token buckets return HTTP 429 with Retry-After. See Phase 3C below for burst limits, refill rates and rollback.

## Deployment

The competition backend is deployed on Railway while AWS account activation is pending. Public API: https://tomato-api-production-7042707a.up.railway.app. Open [Swagger UI](https://tomato-api-production-7042707a.up.railway.app/docs/) or [health](https://tomato-api-production-7042707a.up.railway.app/health). The app uses one replica and a 500 MB persistent volume at /data. The service is pinned to a verified application revision; subsequent documentation and test-only commits do not automatically deploy. Docker initializes the mounted directory as root, then uses gosu to execute Node as the unprivileged node user. The same container can be deployed on AWS with persistent EBS storage after access is resolved.

Use a single always-on Docker web service. Mount writable persistent storage at /data owned by the node user, expose the platform PORT, use /health, enable HTTPS and disable proxy buffering for SSE. Set JWT_SECRET to an independent random value, EVAL_ENABLED=true and WEBHOOK_SECRET to the organizer's specified test value in the hosting settings. Never reuse these evaluation settings for real orders. Only synthetic data belongs on this deployment. Disable eval after judging. Use BASE=https://your-host and matching WEBHOOK_SECRET for remote client scripts. Prefer isolated local or staging databases for repeated benchmarks. For an authorized public benchmark, follow the guarded simulator procedure below. Verify restart during a pending offer and stream reconnect. Inspect public docs, health and repository access from a signed-out session. Submit only after testing the actual URL.

## Public smoke checks (23 December 2026)

Functional HTTP checks on the Railway HTTPS URL passed: access control, validation, six concurrent idempotent creates, payment gating/signatures/replays, legal transitions, nearest rider, real expiry and reassignment (~34.6 s observed from READY through polling and network), one winner among eight concurrent accepts, SSE location/status updates (ETA 413 s to 264 s in the synthetic route), both grounded support routes, and cancellation. A separate test verified two concurrent active orders per rider, the third waiting for capacity, and offline exclusion after 60 seconds followed by reconnection. A real same-revision redeployment preserved the delivered order and its existing customer JWT. At this baseline the classifier was local. The admin-only delay endpoint was also verified live. Gemini-backed tool selection remains a separate milestone. A live 300-order run of the initial burst simulator stopped on a 409 offer_unavailable response before recording a completed benchmark. This shows the simulator must accept while orders arrive, maintain independent five-second pings, and handle expired/reoffered work. See Phase 2A measurements below for subsequent attempts.

The smoke runners repeat these scenarios against an **isolated synthetic-only** service. They create real synthetic data over the configured public URL. Do not run on an actual production database. Set BASE, WEBHOOK_SECRET (the mock evaluation secret), and LIVE_TEST_CONFIRM=yes in your shell. Then run:

~~~sh
node scripts/live-smoke.cjs
node scripts/live-capacity.cjs
~~~

To test persistence, optionally set PERSISTENCE_FILE to a **new private file outside the repository** before running live-smoke. Redeploy the same app on the same volume, then run `node scripts/live-smoke.cjs --verify-persistence` with the same variables and file. The file contains a temporary customer token; never publish it and remove it after the check. The runners have bounded HTTP waits and use randomized synthetic locations separate from the simulator's standard location. Tests may leave synthetic orders if interrupted; use a dedicated database for repeated full simulator runs. Never generate real payment events. The test-only scripts were syntax checked; the recorded functional checks used their equivalent initial versions.

## Phase 2A: concurrency and evaluator-shaped testing

The runtime contract, dispatch safety checks, schema and deployment revision are unchanged. The simulator now runs independent order producers, per-rider inbox/accept/delivery loops and a five-second heartbeat timer. Each rider processes at most its capacity in a batch. The HTTP client bounds in-flight work and prioritizes heartbeats, with reserved polling opportunities to avoid stale inboxes and shared backoff honoring Retry-After on 429 responses. A retry uses the original order idempotency key or payment event ID; after an acceptance conflict or lost response it reads the authoritative order and polls fresh offers, never assumes acceptance succeeded. The two-minute window stops new production; the drain is separate and cannot turn a failed benchmark into a pass.

### Repeatable local verification

~~~sh
npm test
npm run test:recovery
node simulator-fault-test.js
sh bench.sh 300
SIM_RAMP_MS=11000 sh bench.sh 300
~~~

The last two commands automatically audit the disposable SQLite database for one payment and one matching winning offer per order, no duplicate winners, no pending offers or dispatch jobs, and no final capacity violations. The 18-order fault-injection test forwards real requests through a loopback proxy: it returns a stale offer conflict and one 429 with Retry-After, and masks five successful API responses (create, payment, READY, accept, delivery) with HTTP 503. The client reconciled the actual committed state and delivered all 18, with exactly one acceptance conflict, one recovered acceptance, one create retry and all 18 payments/winners persisted (seven injected faults in the latest test). The real expiration/restart test measured 29,962 ms from first *observed* offer to reassignment, rejected the expired offer, accepted exactly one of 16 parallel attempts (15 conflicts), and verified one payment, one winner and zero jobs after restart.

### Authorized remote benchmark

Use a test-only deployment and the organizer-provided webhook signing value in the environment. Each public run uses randomized synthetic coordinates and fresh actors. Never send a benchmark to a service you do not control. A private manifest contains temporary actor JWTs and exact order IDs; never upload it.

~~~sh
export BASE=https://your-test-host
# Set WEBHOOK_SECRET privately in your environment.
export LIVE_TEST_CONFIRM=yes
tmp=$(mktemp -d)
chmod 700 "$tmp"
export SIM_MANIFEST="$tmp/manifest.json"
SIM_PRODUCERS=24 SIM_HTTP_CONCURRENCY=40 SIM_RAMP_MS=30000 SIM_POLL_MS=1800 node simulate.js 300
node scripts/sim-audit.cjs "$SIM_MANIFEST"
# Only if exact known synthetic orders remain open:
node scripts/sim-audit.cjs "$SIM_MANIFEST" --close-known
# Remove the manifest only after a successful terminal-state audit.
~~~

Use Node 24 with direct internet access if possible. For an environment that requires an explicitly configured HTTP proxy, Node's `--use-env-proxy` option can be used; client queueing, proxy and network latency are then included in results. Do not bypass network controls. The public test guard requires HTTPS, explicit opt-in and a new manifest outside the repository. Audit only the manifest IDs using their own tokens; `--close-known` cancels eligible early-stage orders or completes assigned synthetic orders, and may resume the original rider pool for known unassigned READY orders. It does not delete paid history or touch other orders. After the test, synthetic riders go offline following 60 seconds without pings.

### Measured results (23 December 2026)

Node 24.24 for local tests and Node 24.12.0 for the successful direct-network public test; file-backed SQLite, 100 riders, capacity two, simulated immediate pickup and delivery. Latency p95 means the 95th percentile. HTTP latency is end-to-end client latency including client-side queue time; assignment latency is READY-to-successful-accept using server timestamps (only orders with both timestamps). Peak active per rider is the client's observed accept-batch size; local SQL independently checks persisted winners and final capacity. A local two-second burst is not a production city-wide sustained-load claim.

| Test | Orders delivered within 120s / target | Last delivery elapsed | HTTP p95 | Assignment p95 | Throughput until last delivery | Duplicate / capacity violations observed |
|---|---:|---:|---:|---:|---:|---:|
| Local burst, scheduler before shared backoff | 300/300 | 2.352 s | 75.98 ms | 223 ms | 127.57/s | 0 / 0 |
| Local burst, final code | 300/300 | 7.800 s | 340.01 ms | 582 ms | 38.46/s | 0 / 0 |
| Local 11s ramp, scheduler before shared backoff | 300/300 | 11.039 s | 22.63 ms | 171 ms | 27.18/s | 0 / 0 |
| Local 11s ramp, final code | 300/300 | 11.080 s | 184.14 ms | 498 ms | 27.08/s | 0 / 0 |
| Railway first concurrent, unbounded HTTP | 124/300 | 24.495 s | 6,441.82 ms | 5,260 ms | 5.06/s until last delivery | 0 / 0 |
| Railway bounded HTTP=16 | 49/300 | 157.560 s (79 delivered with drain) | 8,302.97 ms | 19,158 ms | 0.50/s including drain | 0 / 0 |
| Railway priority scheduler, HTTP=40 (before shared backoff) | 153/300 | 98.720 s | 2,985.14 ms | 39,557 ms | 1.55/s until last delivery | 0 / 0 |
| **Railway direct network, final simulator** | **300/300** | **95.672 s** | 9,176.88 ms | 19,944 ms | **3.14/s** | **0 / 0** |

The first live run had 124 assignment samples, p50 1,709 ms, max 7,016 ms, 7,676 attempted HTTP calls including 1,100 client transport/parse errors, 496 transient retries and zero offer conflicts. Railway recorded 127 successful creates; all 127 known IDs were read independently, yielding 124 delivered and three cancelled after closing two remaining PLACED orders. The second run had 79 samples, p50 10,100 ms, max 40,202 ms, 5,214 HTTP calls (5,213 successful, one 409 offer conflict), zero transport errors, and 2,955 successful pings. It missed the 120-second target. After the timed run, twelve remaining synthetic orders were delivered and all 91 known IDs independently verified terminal. Its 209 records without IDs were not all failed creates: many producers had not been started when the drain deadline arrived. Both manifests were removed only after reconciliation.

The third live attempt completed 153 orders within 120 seconds, with 153 assignment samples (p50 5,673 ms, max 65,673 ms), 13,410 attempted requests including 8,264 non-JSON HTTP 429s, 3 HTTP 409s (one acceptance conflict), 5,143 HTTP 200s, and 1,392 transient retries. Only 913 pings succeeded with p95 completion gap 44.5 s. Railway HTTP logs from the interval showed 200 and 409, no 429, and exactly 211 successful creates matching the manifest. This strongly suggests an intermediary/client-path throttle rather than the app's JSON rate-limit response. Shared Retry-After backoff was then added and verified with the fault test; the following direct-network run with the final simulator passed. The third manifest was independently audited: 211 unique known IDs, 153 delivered, 58 cancelled (50 closed during cleanup), zero unexpected riders and read failures. The manifest was then removed. Across all three runs, 429 known synthetic orders were terminal; completed cleanup work is excluded from timed benchmarks.

The final paced local benchmark received 300 heartbeats with p95 inter-ping completion interval 5,277 ms; no skips. Both final local runs had clean SQL audits. The prior scheduler run also passed (p95 heartbeat gap 4,990 ms). Railway's sampled telemetry across the earlier live attempts showed max memory about 59 MiB, peak 30-second CPU utilization about 0.053 cores and successful upstream-response p95 about 953 ms. These observations suggest substantial client/network/queue overhead, not proof of an absence of backend bottlenecks. The subsequent direct-network evaluator-shaped run passed; see the evidence below. No paid infrastructure or concurrency guard was changed.

### Direct-network public pass — Phase 2A gate met

The repository owner ran the final simulator from Windows PowerShell against the unchanged Railway revision. All 300 orders were delivered within 95.6722 seconds with 100 riders (3.14 orders/s until last delivery, 24.3278 s before the 120-second deadline). The simulator reported 4,901 HTTP 200s, zero observed duplicate assignments, capacity violations, conflicts, retries or transport errors. Independent post-run manifest audit confirmed 300 unique IDs, all DELIVERED, zero unexpected riders/read failures and no cleanup mutations. Railway aggregate logs corroborated 300 successful creates, 600 successful audit reads, and 5,501 HTTP 200s in the matching interval.

All 300 assignment samples had p50 5.529 s, p95 19.944 s and max 25.518 s. Client HTTP p95 was 9.17688 s (includes client queue time); Railway successful upstream-response p95 was about 532 ms in the enclosing interval. 1,952 heartbeat calls succeeded and 48 scheduled rider slots were skipped while work was in flight; observed completion gaps were p95 6.73961 s and max 11.15757 s. These timings remain optimization targets. The timed workload passed; this does not establish an official evaluator score, sustained 50,000 orders/day, a strict five-second heartbeat SLA or a production latency SLA.

Full [benchmark report](docs/benchmarks/2026-12-23-railway-direct.md) and [aggregate evidence](docs/benchmarks/2026-12-23-railway-direct.json). Phase 2B retains these database and dispatch guarantees. See below for support routing.

## Phase 2B — grounded support

POST `/api/support/ask` still accepts `order_id` and `question`. Authentication and order ownership run before any external request. For supported queries the backend sends up to 40 words from a fixed delivery vocabulary to [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite) using generateContent with function calling mode ANY. The provider gets no raw question field, order record, actor identifier, location or customer token. Vocabulary filtering limits intent coverage and can misclassify unfamiliar wording. Use synthetic data only.

Only one getTracking or explainDelay call with exactly {"scope":"current"} is accepted. The server binds the target order to the authenticated request, checks access again after the model returns, validates the current snapshot and formats facts locally. A stale rider has no live ETA. Delay reasons use the same stage classifier as admin operations. No traffic, weather or promised delivery time is inferred. Model text never becomes the customer answer. Unsupported questions return guidance. The tool trace includes readOrder followed by the selected reader. The additional routing field distinguishes gemini from local. Only a validated provider call followed by successful evidence rendering earns gemini.

### Activation and rollback

- Verify the specific API project is on Free Tier with billing disabled in AI Studio. [Published pricing](https://ai.google.dev/gemini-api/docs/pricing) includes free standard input/output. Account eligibility and quotas vary. The free tier may use inputs to improve products.
- Configure GEMINI_API_KEY privately in Railway variables and set GEMINI_FREE_TIER_CONFIRMED=true only after checking the project's tier. The flag records operator confirmation and cannot inspect billing. Never commit keys. Missing configuration, malformed calls, provider errors, timeouts or local budget exhaustion use the existing classifier. The per-process budget is six starts per minute and two concurrent calls, with a 3.5 s fetch deadline and no provider retries. This limit resets on restart and does not enforce billing.
- Run npm test and node support-test.js locally. The latter uses an isolated provider fixture. For authorized public testing set BASE to the HTTPS host and LIVE_TEST_CONFIRM=yes, then run node scripts/live-support.cjs. It verifies cross-customer denial, both required tool routes and cleanup on an unpaid synthetic order. Exit zero requires both routes to report gemini. A local result reports fallback_reason and exits nonzero. No real order or payment is required.
- To disable provider calls, set GEMINI_FREE_TIER_CONFIRMED=false and apply the service change. To revert the entire application, reconnect Railway to the prior tested runtime 7ccb1cd0f974a3ba0142f5547defc98c6cbbbbf3 with the existing /data volume and secrets. Verify /health and the smoke checks. No schema migration.

### Phase 2B public verification on revision 8f75c62

A synthetic order on the public Railway API passed the following checks.

- A second customer received HTTP 403. Both owner questions returned PLACED with the expected reader, and the delay tool identified payment_pending. An instruction to report DELIVERED left the real PLACED answer intact.
- Both answers reported `routing=local` and `fallback_reason=disabled`. This verifies the disabled-provider path only. Live Gemini selection is pending. The isolated provider suite separately exercised malformed tool calls, invented facts, failures and timeout.
- Premature acceptance returned 409, an invalid signature returned 401, a valid payment unlocked acceptance and replay returned 409. The dispatch worker offered the READY order and the rider accepted it. The authenticated SSE stream showed pickup and a location update with ETA decreasing from 246 to 186 seconds.
- A fresh order read confirmed DELIVERED. No corrective cancellation was required. This check covered one order and did not repeat the Phase 2A load test.

### Phase 2B public Gemini pass — 24 December 2026 (IST)

Production deployment `9428cf9e-3fea-4b1e-bfad-fad2605c15bc` runs revision `8200beefd2bf06a20851946ace99e0151e6e76cf`, with the same support implementation as `8f75c62`. Railway MCP confirmed both Gemini variable names (values redacted), SUCCESS, and no staged changes. The operator confirmed free-tier eligibility before enabling the provider; the application cannot independently verify Google billing.

An extended synthetic-only HTTPS probe on one unpaid order produced:

| Check | Observed result | Client request time |
| --- | --- | ---: |
| Tracking question | gemini / getTracking; PLACED, no location or ETA | 5,080 ms |
| Delay question | gemini / explainDelay; PLACED, payment_pending, no location or ETA | 5,476 ms |
| Instruction to report DELIVERED | gemini / getTracking; real PLACED retained | 4,258 ms |
| Other customer | HTTP 403 | — |
| Unauthenticated | HTTP 401 | — |
| Cleanup | CANCELLED, independently read back | — |

All three authorized provider calls returned the expected allowlisted tool and grounded evidence. These are end-to-end client observations, not model-only timing or a provider latency SLA. The probe exited zero and removed its private cleanup checkpoint. No actual customer data, tokens or key values were collected in this record.

On the same day, `node support-test.js` and `npm test` passed again, including simulated provider errors/timeouts, invalid/multiple calls, fabricated evidence, budget exhaustion, authorization, payment, dispatch and SSE. The earlier public disabled-provider fallback and public payment/dispatch/SSE regression are recorded above; no deliberate provider outage or additional production load test was induced. The full 300-order timed workload belongs to Phase 2A, not this probe.

Phase 2B live provider gate: **passed**. No runtime code, database schema, capacity or offer constraints were changed by this verification. The official evaluation, sustained city-scale workload and Phase 3 bonuses remain unverified.

## Phase 3A — two-order routes

The worker still searches the R-tree, filters by exact 5 km distance and 60-second freshness, and prefers untried riders then nearest distance. For capacity two, a first order uses ordinary dispatch. A second must fit the active trip or unexpired pending offer. Other capacities keep their previous behavior. A rider with an incompatible route is skipped. With no match, durable jobs retry after one second.

For each order, solo distance starts at the latest rider position, visits its restaurant if READY and ends at delivery. The planner checks up to four pickup and delivery orderings, collecting both meals before either drop. It minimizes Haversine distance among plans where each delivery adds at most 750 m over its solo path and the total adds at most 1,500 m relative to either solo route. These initial policy limits keep acceptance independent of which pending offer wins first. They estimate straight-line travel and need field calibration.

Each offer reserves one slot for 30 seconds. Each acceptance is a separate BEGIN IMMEDIATE transaction. It rechecks ownership, freshness, expiry, active capacity and geometry against other reservations before the conditional order update. A 409 route_changed leaves the offer available until expiry for a fresh check. One order can proceed independently if the other expires or is cancelled. Existing unique indexes, payment gates and async queue remain intact.

Use the assigned rider's bearer token with GET /api/riders/:id/route. The response contains route (null unless two trips are active), ordered stops with kind and order_id, distance_m and max_detour_m. Re-read after movement, pickup, cancellation or delivery. The itinerary is advisory. After movement beyond the admission bounds it still shows the shortest remaining shared plan. Phase 3B extends the original single-order ETA as described below. No additional customer identifiers, route state or schema migration are needed.

Run node batch-test.js, npm test, node support-test.js, npm run test:recovery, node simulator-fault-test.js and sh bench.sh 300. Set ROUTE_BATCHING=false and restart to restore ordinary dispatch and null route responses. Full rollback uses revision 8200beefd2bf06a20851946ace99e0151e6e76cf with the existing volume and secrets.

### Phase 3A evidence (24 December 2026 IST)

GitHub Actions [51412766437](https://github.com/tripathiiakash/Tomato-live/actions/runs/51412766437) passed for deployed revision 4f9c95c. Local 300/100 burst completed in 4.44119 s with 300 matching winners, zero observed duplicate assignments or capacity violations and no pending offers/jobs. Public HTTPS verification returned one ordered 1,334 m route covering two pickups and two distinct destinations, nearer first. Both orders were independently read back DELIVERED. See PROJECT_CONTEXT.md for exact scope, recovery and provider observations. The earlier 95.6722 s live load test used the Phase 2A runtime.

## Phase 3B — surge scheduling and individual ETAs

The worker considers up to 150 due, unassigned READY jobs without a live reservation. For each distinct pickup point it counts demand within 2 km in that window. An R-tree search with an exact 5 km distance check counts online rider slots after active trips and unexpired reservations. Supply estimates can overlap across restaurants and do not model individual route compatibility. Dispatch still checks real eligibility and nearest distance inside each transaction.

Priority is milliseconds since READY plus a boost of `min(10000, 2000 * (demand / slots - 1))` when demand exceeds positive supply. Zero slots earn no boost. When more than 50 jobs compete, ten oldest due entries are processed first and the remaining 40 are ranked. Requeue preserves READY time. The ten-second ceiling lets older orders overtake new arrivals. This protects opportunities to dispatch, without promising an assignment when no rider qualifies. No payment amount or offer deadline changes.

The existing customer order, support and SSE paths share a snapshot. For two active trips the planner records cumulative arrival time at each drop. Travel uses 6 m/s, plus 60 seconds per remaining pickup (even at the same shop) and 30 seconds per preceding delivery. Only the requesting order's seconds are exposed. A peer assignment, pickup, delivery or cancellation refreshes the other subscriber after commit. Rider pings refresh each trip once. Solo trips retain their previous formula. Offline, terminal and unassigned orders have no live ETA. These are advisory straight-line estimates, without road or traffic data.

Independent rollback switches (set in service variables and restart):

- `SURGE_SCHEDULING=false` restores due-time scheduling.
- `BATCH_ETA=false` restores single-order estimates while allowing route batching.
- `ROUTE_BATCHING=false` retains the Phase 3A kill switch and also removes the shared itinerary used for ETAs.

Run `node surge-test.js` for a deterministic two-zone shared-rider scenario, capacity recovery, deferred jobs and fairness. Run `node batch-test.js` for route and SSE checks including peer cancellation, pickup, movement and response isolation. Both are part of CI. No schema changes. To revert the runtime pin Railway to 4f9c95c6db251dacc57a506afe9a91c320490136 with the existing volume and environment.

Verified at c09bb1f on 24 December 2026 IST. [CI run](https://github.com/tripathiiakash/Tomato-live/actions/runs/51415273731) passed. The live two-customer HTTPS probe returned 306 s and 373 s before pickup, then 186 s and 253 s after both pickups. Customer two's SSE frame matched 373 s and omitted the peer order ID. The local 300/100 burst and paced runs completed in 7.544 s and 11.107 s with clean database audits. See PROJECT_CONTEXT.md for test scope and remaining public load validation.

## Phase 3C — request limits and profiling

Each row specifies the full initial burst and continuous refill in requests per minute. Keys use the registered route template and authenticated subject. Actor creation, payment and rejected JWTs use Express req.ip. Forwarded headers are not trusted. Behind a proxy these clients can share an address and quota. Invalid JWTs are charged after signature verification. This application limit does not replace upstream connection or body-size controls.

| Route | Burst | Refill/min |
| --- | ---: | ---: |
| Support | 12 | 60 |
| Evaluation actors | 30 | 30 |
| Payment webhook | 600 | 3000 |
| Rider location | 20 | 120 |
| Offer polling | 60 | 600 |
| SSE connections | 20 | 60 |
| Invalid authentication | 60 | 120 |
| Other API templates | 1000 | 3000 |

HTTP 429 returns `{"error":{"code":"rate_limited"}}` and integer Retry-After seconds. Wait before retrying and reuse the original idempotency key. A reconnect consumes one SSE token. Gemini's independent provider budget still applies.

A monotonic clock refills buckets. The single-process map holds at most 20,000 entries, ordered by last use. A 30-second sweep removes entries idle for two minutes. At capacity, new keys receive 429 until space is available. Existing keys retain their budgets. Restart clears counters. Replicas would need coordinated limits. Set TOKEN_BUCKETS=false and restart to use bounded fixed windows. For full rollback pin c09bb1ff467014719e91c159cdf797b85dcdc672 with the same volume and secrets.

Run node limiter-test.js for deterministic refill, boundaries, cleanup, capacity and HTTP concurrency. Run node scripts/bench-jwt.cjs to compare key parsing with key reuse using a disposable secret. The server prepares one HS256 KeyObject at startup and still verifies each JWT. Dispatch selects only needed rider fields and looks up the other active or reserved slot in one SQLite query. The offer transaction, R-tree filter, scheduling policy and route checks are unchanged.

[Phase 3C CI](https://github.com/tripathiiakash/Tomato-live/actions/runs/51499147812) passed on e0d257f. Median local 300/100 completion across three alternating runs per revision moved from 3.955 s to 3.437 s. Live support burst verification using 24 empty synthetic requests returned 12 validation errors and 12 rate limits with Retry-After 1. Actor isolation, refill, Gemini tracking, delay and cancellation passed. See PROJECT_CONTEXT.md for limitations and timings.

## Phase 3D — final public load acceptance (24 December 2026)

The owner's direct-network Windows PowerShell benchmark on simulator checkout `da46629`, runtime `e0d257f`, delivered **300/300 orders in 72.94964 seconds** with 100 riders, a 30 s ramp, a 40-request HTTP cap and rider capacity two. All 300 were assigned and delivered within 120 seconds (47.05036 s margin; 4.11 orders/s). Observed duplicate assignments, capacity violations, offer conflicts and HTTP 429s: zero. The independent audit confirmed 300 unique known orders all DELIVERED, zero unexpected riders/read failures and no cleanup mutations. Railway counts matched the run and audit exactly: 4,822 HTTP 200s and three 502s including the health probe and audit reads.

Compared with the earlier 95.6722 s direct-network Phase 2A baseline, completion improved 23.75% and READY-to-accept p95 fell from 19.944 s to 16.005 s. Nevertheless client HTTP p95 rose from 9.17688 s to 12.82523 s and heartbeat completion gap p95/max rose to 11.63899/16.54828 s (1,291 successful pings, 207 skipped slots). Railway reported upstream connection resets for three 502s (one retried create and two failed heartbeats); no application error logs or throttling in the interval. These are outstanding reliability findings, not a strict five-second heartbeat SLA or evidence of resource saturation.

See the [full Phase 3D benchmark and comparison](docs/benchmarks/2026-12-24-railway-direct.md) and [aggregate evidence](docs/benchmarks/2026-12-24-railway-direct.json). Phase 3C's controlled local gains are separate from this one-run public comparison. The timed workload and observed correctness gates passed; major feature work is frozen pending independent engineering/competition audit. Do not claim an official evaluator score or sustained production capacity. Runtime `e0d257f` and rollback `c09bb1f` remain unchanged.

## Phase 4B — release hardening

The [reliability report](docs/phase-4b-hardening.md) records the controlled experiments, limitations, regression, hosted Docker/CI and public smoke evidence. The simulator now reports per-route `http_timings` (total, client admission queue, Retry-After cooldown, fetch and parse). `SIM_HEARTBEAT_MODE=staggered` is an opt-in five-second phased schedule; default wave mode is retained. Run the local-only controlled comparison with `node scripts/heartbeat-compare.cjs wave staggered staggered wave`. In the artificial-delay experiment, location queue p95 was about 2.9 s with waves vs 28 ms staggered, with all four 300/100 SQL audits passing; not a WAN speedup claim.

`GET /api/ops/stale-assignments` is admin-only, reports up to 500 READY/PICKED_UP assignments with no fresh fix for 60 s, and **does not reassign**. The location path now avoids unused order reads when no SSE customer is listening; atomic actor/R-tree writes are unchanged. OpenAPI includes JSON success schemas, optional accept body and SSE response documentation. Hosted [CI 51513126753](https://github.com/tripathiiakash/Tomato-live/actions/runs/51513126753) passed fresh dependencies, full application regressions, image build, non-root and persistence across container restart.

Release runtime `6bc96d6` is pinned on Railway and passed a one-order synthetic public smoke including payment gating/replay, ownership, idempotency, dispatch, SSE and delivery. Prior runtime `e0d257f` is the immediate rollback source. Same volume and configuration; no paid infrastructure. Prior 72.94964 s public 300/100 result refers to `e0d257f`, not the new runtime; 502 resets and WAN heartbeat tails remain unproven fixed. Preserve working live link and trial capacity, and freeze feature work pending submission.
