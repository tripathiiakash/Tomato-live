# Phase 4B — targeted release hardening (24 Dec 2026 IST)

Scope: freeze major features; preserve evaluator contract, dispatch/custody, payment, rate limiting, batching, surge and grounded support. Baseline audit: [Phase 4A](phase-4a-audit.md), GitHub `6068998`, previously verified public runtime `e0d257f`. No schema migrations, new dependencies, replicas or paid resources.

## Findings and decisions

- **What:** distinguish the simulator's admission queue, shared Retry-After cooldown and fetch-plus-body-parse timing by fixed route category. **Why:** previous HTTP p95 included client admission; Railway's upstream p95 alone cannot explain all WAN latency. **How:** record each attempt's monotonic timestamps, keep the old total p95 and add `http_timings`. Fetch-plus-parse still includes transport, connection pooling, server response, body and parse; it is not pure server latency. Percentiles are separate distributions, not additive.
- **What:** add opt-in `SIM_HEARTBEAT_MODE=staggered`. **Why:** synchronized 100-rider waves may create avoidable queue pressure. **How:** phase-align each rider over a five-second period, retain one in-flight ping per actor and the existing priority and concurrency cap; count success, failure, skip, and rider coverage. Default `wave` preserves historical comparability; no increase in effective request limit. Skipped slots are not made up by bursts.
- **What:** stop reading active orders when nobody subscribes to rider location updates. **Why:** location writes are high frequency; unnecessary snapshots consume SQLite/event-loop time. **How:** keep the existing actor and R-tree writes in one transaction, then return early if no streams; otherwise publish only subscribed active orders. Status changes still refresh batch peers. Dual SSE tests verify batch-specific ETA and privacy.
- **What:** admin-only `GET /api/ops/stale-assignments`. **Why:** an assigned READY/PICKED_UP order can still require human attention after >60 s silence. **How:** read up to 500 stale assigned orders, oldest fix first; return order/rider ID, status, last-seen epoch milliseconds (or null), age seconds and reason. It does not write an assignment, offer, payment or job; ETA remains null until rider resumes. There is no safe auto-reassignment without an ownership-revocation/custody policy, especially after pickup. Operators must verify custody out of band; this endpoint is visibility, not automated recovery.
- **What:** document success payloads, errors, SSE frames and optional accept body in the OpenAPI document. **Why:** evaluator and developer interoperability. **How:** response documentation module; no changes to existing request validation or error contract.
- **What:** add a hosted container build/smoke to the existing CI. **How:** fresh disposable container/volume, check /health, /docs, non-root PID 1 and persisted order after restart. Deletes only that disposable volume, not production storage.

## Controlled experiments

### Location path (local, no SSE subscribers)
`node scripts/location-profile.cjs ../audit4` compared the frozen source to the candidate in three runs each (100 riders, 200 active assignments, 1,000 real HTTP pings, 40 concurrent). DB wrapper timings are nested and may overlap. Filesystem, host and Node version affect timings.

| Metric | Baseline samples | Candidate samples |
|---|---|---|
| HTTP p95 (ms) | 177.7206, 134.3107, 257.7696 | 386.0601, 141.8359, 196.4607 |
| Transaction p95 (ms) | 0.3759, 0.2145, 0.2926 | 0.2024, 0.2769, 0.2313 |
| Active trips reads per 1,000 pings | 1,000 | 0 |
| Individual order reads per 1,000 pings | 2,000 | 0 |
| Writes and transactions | 2,000 writes; 1,000 transactions | unchanged |

Measured redundant DB reads disappear; median HTTP p95 **did not improve** (177.72 to 196.46 ms). Do not infer a WAN speedup from this microprofile. Active subscriber workload is a different case.

### Heartbeat phasing (local artificial delay)
`node scripts/heartbeat-compare.cjs wave staggered staggered wave` ran ABBA with fresh isolated databases. 300 orders, 100 riders, 24 producer workers, 40 request cap, 30 s ramp, 1.8 s poll. Local proxy adds 1,400 ms to every location request and 100 ms to other requests before forwarding. This is a contention experiment, **not a public benchmark**.

| Mode | Delivery time (s) | Total HTTP p95 (ms) | All queue p95 (ms) | Location queue p95 (ms) | Assignment p95 (ms) | Gap p95/max (ms) | Skips |
|---|---:|---:|---:|---:|---:|---:|---:|
| wave | 35.11536 | 3498.96 | 3034.15 | 2899.96 | 4877 | 5035.19 / 5068.29 | 0 |
| staggered | 31.25774 | 1450.74 | 1282.30 | 27.49 | 2660 | 5029.40 / 5318.11 | 0 |
| staggered | 31.56129 | 1420.33 | 1145.43 | 27.59 | 2658 | 5030.21 / 5084.47 | 0 |
| wave | 34.53843 | 3199.42 | 2979.70 | 2925.74 | 4976 | 5042.68 / 5063.25 | 0 |

All four runs: 300/300 delivered within 120 s, all 100 riders successful, no observed duplicate assignments/capacity violations, independent SQL audit confirms 300 payments and winning offers, no missing/mismatched/duplicate winner, pending offer/job or final capacity violation. Both modes had zero skipped slots, so no measured reduction in skips; staggered worst gap was higher in one run. Fetch-plus-parse location p95 was 1616.37/1506.40 ms (wave) versus 1429.02/1421.89 ms (staggered). Controlled queue pressure improves; real WAN benefit remains unverified.

## Regression evidence

Node 24.24.0 with existing lockfile dependencies, local isolated synthetic tests, no external Gemini requests. All 12 commands exited zero: npm test (default and TOKEN_BUCKETS=false), contract-audit, release-hardening, support, batch, surge, limiter, restart recovery, simulator fault test in both heartbeat modes and 300-order burst.
- Restart/expiry: 30.180 s since original offer observed; 16 simultaneous accepts, one winner/15 conflicts, one persisted winner and payment, zero remaining jobs.
- Simulator lost-response and stale-inbox recovery: both modes delivered 18/18 and passed SQL audit.
- Burst: 3.80359 s, 78.87 delivered orders/s, HTTP p95 140.28 ms, READY-to-accept p95 289 ms, 4,224 HTTP 200s, no duplicate/capacity/conflict/429/retry findings. One ping per rider in this short run, so gap p95 null. Independent SQL audit confirmed all 300 delivered, 300 payments/winners, zero pending jobs and violations.
- Stale assignments: READY and PICKED_UP remain owned by the original rider despite another online rider; admin sees alerts, other customers denied; a returning ping restores live ETA on both customer-specific SSE streams; no peer data leak.
- Prior public 300/100 run on e0d257f: 72.94964 s, 12.82523 s total HTTP p95, 11.63899 s heartbeat gap p95, 207 skipped slots and three upstream 502s. This remains historical evidence, not a measurement of the new runtime. The local burst is not comparable to that WAN/ramp workload.

## Hosted CI and container

The existing audit revision `6068998` had a successful hosted run ([51510612511](https://github.com/tripathiiakash/Tomato-live/actions/runs/51510612511)). First Phase 4B run [51512771558](https://github.com/tripathiiakash/Tomato-live/actions/runs/51512771558) passed API checks and Docker build, but the container smoke failed; its first diagnostic was insufficient to establish the exact failure stage. The follow-up test refreshes a dynamically mapped port after restart, explicitly sets the internal port, and logs only disposable container diagnostics. [Hosted run 51513126753](https://github.com/tripathiiakash/Tomato-live/actions/runs/51513126753) on `6bc96d6` succeeded: fresh npm ci, every regression command, Docker build, initial health, non-root PID 1, docs, and persisted order read after restart. Both npm ci operations reported zero known vulnerabilities at run time; this is not a full security audit or guarantee.

## Remaining limitations and release gate
- Public full workload has not been repeated after these bounded changes. Public 502 resets and WAN heartbeat/latency tails remain open operational risks, not proven fixed. Five-second pings are scheduled, not guaranteed delivered every five seconds. Re-measure only when necessary and use both queue and fetch metrics.
- Stale accepted riders are reported, not transferred. An explicit custody/revocation protocol remains a post-competition feature.
- Single-node SQLite WAL, in-process SSE and limiter state, synthetic-data retention and open-stream lifecycle restrictions remain as in Phase 4A. This is a competition deployment, not evidence of sustained 50,000 orders/day in production.
- Keep the exact challenge evaluator flag and webhook setup during judging; do not expose JWT/Gemini secrets. Keep service on one replica with the same /data mount and no paid infrastructure. Verify the trial expiry and remaining allowance in the user's dashboard through judging. Disable public evaluation hooks after judging, not before.
- The Docker smoke needs local Docker or hosted Actions; local shell had no Docker binary. The profile uses a disposable SQLite file and was run on Linux. For baseline profiling check out the exact old revision separately with installed dependencies; use `node scripts/location-profile.cjs <baseline-directory>` from the candidate checkout.

## Public release verification

Pinned runtime: `6bc96d6acca23b223ec7d907d3a58c98322e333c`; Railway production deployment `57cb1a78-2f29-46f1-8f6e-fab0088cb7f0` SUCCESS. Same 500 MB /data volume, HTTPS domain and /health health check; no pending changes or new resources. Previous `e0d257f` deployment remained rollback-capable when re-pinned (no schema changes); older pinned baselines `c09bb1f` and `8200bee` remain available by source revision.

After deployment, a bounded synthetic public smoke passed (22 JSON/API requests plus docs and SSE): health, Swagger UI, OpenAPI-response schemas, unauthorized and non-admin stale-assignment access rejection, foreign-order rejection, idempotent create, unpaid acceptance rejection, signed payment and replay rejection, dispatch offer acceptance, SSE movement and finite ETA, pickup and delivery, final authorized read DELIVERED. Only that one synthetic order was used, and it was verified terminal; rows retained for audit. No new full public benchmark, live provider call, admin JWT issue, or volume-destroying operation. Provider grounding re-tested locally using isolated fixtures; existing genuine Gemini verification is historical evidence.

Railway billing read after deployment: trial, USD 0 current/projected bill, USD 0.01 cumulative usage as rounded by billing, credit balance field USD 5.00 (not a precise real-time remaining-credit measurement). Earlier user billing screenshot reported USD 4.99 remaining. No subscription upgrades or paid services. The user's billing dashboard remains authoritative for exact expiry/available balance.

**Decision:** conditional competition release GO on `6bc96d6` after hosted and bounded public verification. Keep runtime frozen, confirm public endpoints/repository and trial coverage before submission, then devote remaining time to understanding the code and practicing the 20-minute walkthrough. Do not present historical benchmarks as new-runtime measurements or claim a strict heartbeat SLA.
