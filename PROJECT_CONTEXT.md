# Project context

## Objective

Implement Tomato Live's concurrency-safe order dispatch, real-time tracking, payment verification and order support API. The evaluation contract and live deployment are the priorities.

## Starting architecture

The current prototype is Node.js 24, Express, Zod, JWT, SQLite WAL with R*Tree, durable database jobs, SSE and a local support intent classifier that calls authorized order readers. It is designed for a single server with persistent storage.

The initial GitHub Actions run passed. The public service is now deployed on Railway (temporary fallback). The SQLite version is retained as a working baseline. A PostgreSQL/PostGIS or Redis investigation may proceed in an isolated branch when there is a concrete benefit and enough time to preserve full contract coverage.

## Current evidence

The latest 22 December 2026 local run passed `npm test`, then `sh bench.sh 200` and `sh bench.sh 300`. In the 300-order burst test, 100 simulated riders with capacity two completed 300 orders in 2.508 seconds, at a peak active count of two per rider. Mixed HTTP p95 was 22 ms. No duplicate assignment was observed. This is an accelerated local simulation, not sustained load or public performance. A separate recovery test passed against a temporary file-backed database with an abrupt process restart, a real 30-second offer expiration, payment replay rejection, reassignment and durable delivered status.

## 23 December 2026: Phase 1B live deployment

Railway project Tomato-live, production, service tomato-api, Amsterdam (ams), one replica, 0.5 GB memory limit, 1 vCPU limit, 500 MB persistent volume /data, /health and a managed HTTPS domain: https://tomato-api-production-7042707a.up.railway.app. Trial plan only; no paid subscription. Public application pinned to GitHub revision 7ccb1cd0f974a3ba0142f5547defc98c6cbbbbf3 (Docker-only fix). GitHub baseline runtime files matched local prototype hashes. First deployment failed because the mount replaced directory ownership. Docker now initializes /data and drops privileges with gosu before running the API as node. Local npm test and GitHub Actions run 51381380940 passed. Verified successful deployment e95a934d, then same-revision redeployment 2e6936cb.

Black-box smoke checks passed over HTTPS: health and OpenAPI, ownership/validation/idempotency, payment signature/staleness/replay gate, nearest offer, real 30-second expiry (34.6 s from READY observed with network and polling), 1 winner from 8 accept attempts, SSE with updated location/status and ETA 413 -> 264 seconds, grounded support answers, cancel/deliver, capacity of 2 (third assigned only after delivery), 60-second offline detection and reconnect. Delivered status and original customer authorization survived redeployment. Runtime monitoring dashboard includes CPU, memory, volume usage and HTTP 5xx responses. The initial 300-order live simulation aborted on 409 offer_unavailable before the final benchmark; that specific aborted run does not support a live throughput or p95 claim. Improve the simulator to accept concurrently with order production, run an independent five-second heartbeat, and retry by polling fresh offers after conflicts. The admin-only delay endpoint was verified live with a temporary token. Because the Railway connector only returns variable names, the JWT signing secret was rotated during test cleanup, intentionally invalidating earlier synthetic tokens. Gemini integration remains pending. No private secrets or tokens are stored in Git.

## Next actions

- Completed: Railway persistent HTTPS deployment and same-revision redeployment persistence check. AWS case 179804287900264 is open; AWS migration remains separate.
- Completed Phase 2A timed gate: local burst and paced 300/100, restart/expiry race, fault-injection and database audits passed; owner direct-network public run delivered 300/300 within 95.6722 s. Official evaluator remaining; live latency and heartbeat optimization remain follow-up work.
- Confirm the request payloads and response behavior against any additional official examples.
- Next (Phase 2B): add genuine model-backed AI tool selection, authorization, evidence validation, bounded provider timeouts, safe local fallback and a question evaluation suite. Preserve current public baseline until local and live regression checks pass; no paid changes.
- Strengthen the concurrency tests and add dispatch/stream latency instrumentation.
- Consider route batching and surge-aware scheduling after the mandatory contract passes.
- Record actual results and limitations before submission.

## Scope and safeguards

Only synthetic evaluation data belongs on the public service. Use independent secrets in the deployment environment and enable actor creation only for evaluation. Keep the database, private tokens, personal notes and logs containing location data out of Git. Never reuse the evaluation signing secret for real payments.

The original local prototype is preserved as a fallback. Architecture changes need to be supported by the same black-box tests. Document measured evidence, including failures and limitations.


## 23 December 2026: Phase 2A performance hardening

No runtime or deployed revision changed. Simulator now has independent five-second rider heartbeats, concurrent order producers and capacity-bounded rider loops; stable idempotency/payment keys, conflict reconciliation, bounded prioritized HTTP, deadline and separate drain, private per-run manifest and aggregate metrics. Added disposable SQLite audit, real expiration/restart 16-way race (1 winner, 15 conflicts), and an 18-order fault proxy test (7 injected failures including a 429 with Retry-After, all delivered, one recovered acceptance).

Latest local 300-order burst: 7.800 s, 38.46 orders/s, HTTP p95 340.01 ms, assignment p95 582 ms. Paced 11-second run: 11.080 s, 27.08 orders/s, HTTP p95 184.14 ms, assignment p95 498 ms, 300 heartbeats, p95 interval 5,277 ms. Prior scheduler runs were faster (2.352 s burst, 11.039 s paced); record environment-dependent variation rather than promising a fixed latency. Both database audits: 300 orders, payments and matching winners; zero duplicate winners, open jobs, pending offers or final capacity violations. Initial concurrent Railway run delivered 124 within two minutes but experienced 1,100 transport/parse errors; second 16-in-flight attempt had zero transport errors, delivered 49 within two minutes (79 with drain), and substantial client wait. Cleanup independently confirmed 127 and 91 terminal known orders respectively. No user data deleted, no token manifests committed. See README for full metrics and guarded repeat/audit commands.
Third live run: 153/300 delivered within 120 seconds; 8,264 non-JSON 429s, 3 HTTP 409s, 5,143 200s, 211 known creations, and 0 observed duplicate assignments/capacity violations. Railway logs show no matching app-side 429s. Shared backoff now respects Retry-After and passed local fault injection. At that point the 300/100 target was unverified; the following owner direct-network run uses the final shared-backoff simulator and passes the timed gate. The third manifest was independently audited: 211 unique known IDs, 153 delivered, 58 cancelled (50 closed during cleanup), zero unexpected riders and read failures. The manifest was then removed. Across all three runs, 429 known synthetic orders were terminal; completed cleanup work is excluded from timed benchmarks.

## 23 December 2026: Phase 2A direct-network acceptance evidence

Owner's Windows PowerShell (Node 24.12.0), final simulator revision b84e2c5b5d6c1a922505c3eb9433a3ca8c1555ef, unchanged deployed runtime revision 7ccb1cd0f974a3ba0142f5547defc98c6cbbbbf3. 300/300 delivered with 100 riders and capacity two in 95.6722 s (3.14/s; 24.3278 s margin). All 4,901 timed requests HTTP 200, zero observed duplicate assignments, capacity violations, offer conflicts, retries or transport errors. Assignment p50/p95/max 5.529/19.944/25.518 s (300 samples); client HTTP p95 9.17688 s. 1,952 successful pings, 48 skipped slots, p95/max completion gaps 6.73961/11.15757 s. Post-run read-only audit: 300 unique known orders all DELIVERED, no unexpected rider or read failures, no cleanup mutations. Matching Railway logs: 300 successful creates, 600 successful order reads, 5,501 HTTP 200s, upstream-response p95 approximately 532 ms. Source: owner terminal aggregates and Railway logs; private manifest not uploaded. Prior attempts plus this run account for 729 known terminal synthetic orders.

Status: Phase 2A timed and observed-concurrency gates passed. Ready for Phase 2B; retain the runtime, avoid paid upgrades, and keep tail latency/heartbeat completion gaps as explicit optimization targets. Official evaluator and sustained workload are not yet verified. See [benchmark evidence](docs/benchmarks/2026-12-23-railway-direct.md) and its machine-readable summary.

## Phase 2B — support implementation

Gemini 3.1 Flash-Lite selects an allowlisted read tool from restricted intent keywords. Authorization runs before and after selection. The application validates current evidence and renders answers locally. Provider access requires both private GEMINI_API_KEY and GEMINI_FREE_TIER_CONFIRMED=true for a verified unbilled project. Keep real customer data out of this synthetic service. See README for the isolated provider tests, live probe and rollback to 7ccb1cd0.

Local verification passed for lifecycle, ownership, invalid calls, injection, fabricated prose, failure, timeout, fresh evidence, expiry/restart race (1/16 winner), seven injected simulator faults and a 300/100 regression (5.69073 s, HTTP p95 212.79 ms, assignment p95 447 ms, zero observed duplicate assignments or capacity violations, clean SQL audit). The earlier 95.6722 s public run belongs to Phase 2A. Require two gemini routes from scripts/live-support.cjs before claiming live provider verification. Local routing alone does not verify the provider.

### Phase 2B live follow-up on 8f75c62

GitHub main and Railway runtime matched at probe time. The sole production service exposed neither Gemini variable name and had no staged change. Public tracking and delay queries used local/disabled. Cross-customer denial, resistance to a false delivery instruction, signed payment and replay, offer acceptance, live SSE ETA 246 -> 186 s and final DELIVERED read passed. The isolated provider suite and HTTP lifecycle suite passed again. Keep genuine provider verification open until the deployed probe reports gemini for both tools. No paid changes or runtime modifications during this check.

## 24 December 2026 (IST): Phase 2B live Gemini acceptance

Resolved the missing service configuration through the authenticated Railway dashboard: operator-entered private key and confirmed-free-tier flag were deployed. Railway MCP verified both names (redacted values), no staged changes and SUCCESS deployment 9428cf9e-3fea-4b1e-bfad-fad2605c15bc at GitHub revision 8200beefd2bf06a20851946ace99e0151e6e76cf. Support runtime code matches the previously verified revision 8f75c62.

Actual HTTPS probe on one unpaid synthetic order: getTracking returned routing=gemini, PLACED and no location/ETA (5,080 ms client elapsed); explainDelay returned routing=gemini, PLACED, payment_pending and no location/ETA (5,476 ms); false DELIVERED instruction returned routing=gemini, getTracking and actual PLACED (4,258 ms). Foreign customer got 403; unauthenticated got 401. Cancellation and independent read confirmed CANCELLED; probe exited zero and its private checkpoint was removed. Local isolated provider suite and HTTP lifecycle suite passed again. Previous live local/disabled fallback and regression remain valid for the unchanged runtime; intentional provider outages were only tested with isolated fixtures. No new concurrent-load claim, paid upgrade, infrastructure provision, private-data export or runtime/schema change.

Status: Phase 2B genuine provider gate PASSED. Next Phase 3: route-aware capacity-two grouping with bounded detour and atomic reservations, surge-aware scheduling with fairness, stronger bounded rate limiting and regression tests. Keep the exact evaluator contract and nearest-rider behavior when bonuses are inapplicable. Implement incrementally behind reversible configuration and require the Phase 2A concurrency gate plus both live support routes after changing runtime. Preserve the validated revision and SQLite volume as rollback; never represent planned bonuses as delivered.

## 24 December 2026 IST — Phase 3A

Railway deployment 21f07cf8-c4cb-47d3-898c-8af67afb693f succeeded at 4f9c95c6db251dacc57a506afe9a91c320490136. GitHub Actions push run 51412766437 passed. Preserved the volume, single replica, authentication, SQL indexes, transaction boundaries and evaluator paths. The rider-only route endpoint exposes a recomputed advisory itinerary. ROUTE_BATCHING=false disables admission filtering and route output after restart. Full rollback remains 8200beefd2bf06a20851946ace99e0151e6e76cf.

Local checks passed for precedence, distance limits in both acceptance orders, an incompatible pending pair diverted to the next rider, offline rejection and reconnect, two winners across 16 attempts on two offers, foreign route denial, cancellation, expiry, requeue and delivery. Separate real restart/expiry test observed reassignment in 29,987 ms from first observation with one winner, 15 conflicts and zero remaining jobs. HTTP suite passed enabled and disabled, including payments, SSE and ETA. Isolated support tests and all seven injected simulator faults passed.

Final local burst delivered 300/300 with 100 riders in 4.44119 s, 67.55/s, 4,147 HTTP 200s, client HTTP p95 235.33 ms and assignment p95 363 ms. SQL audit found 300 payments, 300 matching winners, zero duplicates, remaining offers/jobs or final capacity violations. This burst ended before the second heartbeat. A full direct-network Phase 3A public benchmark remains outstanding.

Public OpenAPI exposed the new route alongside the evaluator paths. A live synthetic pair with one rider and two distinct destinations returned two pickups followed by two drops, nearer first, 1,334 m total and 0 m estimated maximum detour. Both orders were read back DELIVERED. First live support probe denied foreign and missing credentials, routed tracking and the injection test via Gemini, and safely returned payment_pending via local fallback on a provider timeout. The probe correctly exited nonzero and verified CANCELLED.

A second HTTPS support probe passed all three genuine Gemini requests (tracking 1,058 ms, delay 2,290 ms and false delivery instruction 1,507 ms client elapsed), 403/401 checks and verified cancellation. No timeout or authentication setting changed. All four orders from these Phase 3A probes reached terminal status. Future work includes direct-network load verification and surge scheduling.

## Phase 3B — 24 December 2026 IST

Worker priority is advisory and bounded. SQLite job rechecks, nearest eligible rider selection, reservations, conditional acceptance and unique winner indexes stay authoritative. See README for thresholds and reversible SURGE_SCHEDULING and BATCH_ETA flags. Phase 3A rollback is 4f9c95c6db251dacc57a506afe9a91c320490136. Earlier baseline 8200bee remains available.

Local regression passed with features enabled and HTTP lifecycle also passed with both disabled. Deterministic scheduling and batching tests, isolated support fixtures, seven simulator faults with 18/18 delivered and real restart/expiry recovery passed (30,293 ms observed, 1 winner and 15 conflicts). Local burst 300/100 delivered in 7.54414 s at 39.77/s, 5,093 HTTP 200s, HTTP p95 327.45 ms, assignment p50/p95/max 239/654/1,013 ms. 200 heartbeats, zero skips, p95 completion interval 4,947.46 ms. SQL audit confirmed 300 payments and matching winners, zero duplicate winners, final capacity violations, pending offers or jobs. Slower than the 4.44119 s Phase 3A sample. No causal speed claim or fresh public 300/100 result.

Paced local 11 s ramp delivered 300/300 in 11.10697 s (27.01/s), HTTP p95 182.70 ms, assignment p95 361 ms, 300 successful pings with zero skips and p95 gap 4,888.42 ms. Clean SQL audit. GitHub Actions 51415273731 passed. Railway deployment c2d5f085-3f89-4f8b-ba88-4bbf6871d0bb succeeded on c09bb1ff467014719e91c159cdf797b85dcdc672. HTTPS smoke verified OpenAPI, payment, dispatch, 1,334 m pair, distinct owner ETAs 306/373 s before pickup and 186/253 s after both pickups. Second customer's SSE snapshot matched 373 s. Own reads and sampled frame excluded peer order ID. Both deliveries confirmed. Separate genuine Gemini tracking, delay and false delivery instruction checks passed with 403/401 and confirmed cancellation. All three test orders terminal. Surge competition was exercised in controlled local tests only.

## Phase 3C — 24 December 2026 IST

Runtime e0d257f. Phase 3B rollback c09bb1f. Default token buckets and bounded fixed-window fallback are documented in README. CI covers both modes. The test for 60 rapid support requests remains in legacy mode. Default admits a 12-request burst. The new HTTP test sent 20 simultaneous support requests and verified 12 successes and eight structured 429s. Clock-driven tests cover boundary crossings, refill, idle cleanup and 100,000 distinct overflow attempts against a three-entry test cap.

Profiling before the workspace restart: three local 300/100 runs with surge enabled took 3.489, 3.800 and 4.234 s. Disabled took 4.885, 5.122 and 3.567 s. The earlier 7.544 s sample was not consistently reproduced. Node CPU sampling identified repeated createPublicKey parsing (322 self samples before key reuse, zero in the comparison profile) and SQLite candidate reads. Key reuse alone did not establish a full-workload speedup. After restart, median time for 2,000 JWT verifications over three rounds was 106.42 ms with a string and 32.60 ms with the prepared key.

Controlled post-restart comparison using Node 24.24.0, sh bench.sh 300, default simulator settings, fresh SQLite each run, order old/new/new/old/old/new. Baseline c09bb1f completion times 3.955, 4.058, 3.061 s. Final 3.911, 3.437, 3.204 s. Median per-run HTTP p95 194.16 vs 151.83 ms and assignment p95 382 vs 282 ms. All six delivered 300 with clean SQL audits. Separate final bursts took 3.258, 5.120 and 3.081 s. An 11 s ramp finished in 11.139 s with HTTP p95 54.77 ms, assignment p95 199 ms, 300 pings, zero skips and p95 gap 5.033 s. Short local observations only. The direct-network public benchmark remains outstanding.

Local lifecycle, support, batching, surge, limiter, seven injected faults (18/18 delivered) and real restart/expiry tests passed. Recovery observed 29,979 ms until reassignment, one winner, 15 conflicts and no remaining jobs.

Railway deployment d443bba1-3981-4009-bd13-e23814c8991b succeeded. GitHub Actions 51499147812 passed. All 12 public OpenAPI operations described Retry-After. 24 concurrent empty support requests from one synthetic customer yielded 12 expected validation errors and 12 structured 429s with Retry-After 1. Second actor reached validation independently, first recovered after refill. A separate owner probe returned genuine Gemini routing for both tools, denied a foreign customer and verified CANCELLED on readback. The live probe used a 45 s client timeout. No provider deadline change. Next step is a direct-network public load run and final audit.
