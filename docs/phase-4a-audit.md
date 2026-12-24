# Phase 4A engineering audit · 24 December 2026

**Decision — conditional GO for the competition.** Keep the tested deployment and freeze major features. Verify the public URL immediately before submission. The official evaluator, walkthrough score and sustained city-scale throughput remain unknown.

## Scope and provenance

GitHub metadata showed a public repository created on 22 December 2026 at 17:08:58 UTC, after the stated 21 December unlock. Reviewed main 40837cc against Railway e0d257f. GitHub comparison listed only README, PROJECT_CONTEXT and benchmark documentation differences. Railway reported SUCCESS and rollback capability for c09bb1f and 8200bee. Used read-only Railway data and isolated local tests. No live writes, secrets, paid changes or provider calls for this audit.

## Evidence against the brief

All paths below use /api except /docs. Local checks used Node 24.24.0, existing installed dependencies and disposable SQLite databases. The new check runs with `node scripts/contract-audit.cjs`. It uses a loopback server, random local secrets and no Gemini egress. It exercises the real worker and checks all ten required API method/path pairs in the generated specification.

| Requirement | Evidence and qualification |
| --- | --- |
| M1 roles, validation, errors, docs | Local pass. HS256 JWT role and subject checks, ownership, invalid location, missing header, admin ops, forbidden reads and /docs. Zod and error.code envelope. OpenAPI successfully exposes the operations but has sparse success schemas. |
| Actor hook | POST /eval/actors accepts riders, restaurants, customers, near and rider_capacity with EVAL_ENABLED=true. Test uses returned ids, tokens and capacity. New riders start online at near. Keep synthetic only. |
| M2 state and idempotency | POST /orders with Idempotency-Key, GET /orders/{id} and POST /orders/{id}/status passed. id/status/total checked. 15 concurrent identical creations converge. Changed payload conflicts, separate customer may reuse key. Payment gates ACCEPTED. PLACED and ACCEPTED allow shop/customer cancellation, READY only admin. Terminal repeat rejected. |
| M3 location | POST /riders/{id}/location updates actor and R-tree atomically. Exact great-circle filtering after bounding box, 5 km dispatch radius and 60 s freshness. Local offline and reconnect tests pass. Public cadence degraded under load. |
| M4 asynchronous dispatch | READY and durable job commit together. Worker polls every 100 ms. GET /riders/{id}/offers returns offer_id and order_id. POST /riders/{id}/offers/{offerId}/accept checks rider, pending state, deadline, freshness, current capacity and compatibility under BEGIN IMMEDIATE. Conditional READY/unassigned update and partial unique pending/won indexes guard winners. Local expiry, race and restart pass. Post-accept disappearance remains an operational limitation. |
| M5 live tracking | GET /orders/{id}/track sends authorized SSE snapshots, movement, ETA and status, with 10 s refresh. Local cross-owner denial and reconnect after pickup passed. Reconnect gets latest state without history. Batch ETA tests include movement, cancellation and peer ID exclusion. |
| M6 payment | POST /payments/webhook verifies X-Signature over timestamp, dot and raw bytes using HMAC-SHA256 with a five-minute window. Amount, event uniqueness and one payment per order checked transactionally. Signed wrong amount left paid=0, valid payment subsequently succeeded. Bad signature, stale and replay tests passed. Live secret was not read. |
| M7 support | POST /support/ask and GET /ops/delays. Ownership before egress, two allowlisted tools, strict current scope, fresh evidence, server-rendered answers, 3.5 s deadline and local fallback. Provider fixtures passed invalid arguments, fabrication, timeout and quota cases. Genuine routing is prior live evidence only. Delay labels describe stages, never inferred external causes. |
| G1/G2 | Parallel accept and recovery integration tests passed. simulate.js defaults to 200 orders and 100 riders. Exercised 300/100 with three configurations. |
| Batching | Capacity-two pair planner checks pickup precedence, detour and incremental distance for active and reserved work. Sixteen competing accepts produced two winners across two orders. Route is advisory, the state machine enforces pickup before delivery per order. |
| Surge | Local deterministic tests passed for demand vs available slots, aging, recovery and FIFO protection. Scores the first 150 eligible due jobs, processes up to 50 and protects ten under backlog. Reserves nearest compatible rider separately. Public workload doesn't isolate surge behavior. |
| Rate limits | Both middleware modes passed. Default tests covered refill, bounded memory, cleanup, isolation and Retry-After. Public benchmark had no 429s. Process-local counters reset on restart and anonymous clients behind one proxy can share a quota. |

## Reproduction and measurements

Ran npm test with default settings and TOKEN_BUCKETS=false, support-test.js, batch-test.js, surge-test.js, limiter-test.js, npm run test:recovery, simulator-fault-test.js and the new contract audit. All passed. A real restart and expiry produced reassignment 30.117 s after the first observed offer, one winner and 15 conflicts, one persisted payment and no remaining jobs. Seven injected failures yielded 18/18 delivered, one reconciled accept and one transient retry.

| sh bench.sh 300 with 100 riders | Elapsed | HTTP p95 | Assignment p95 | Pings / skipped |
| --- | ---: | ---: | ---: | ---: |
| Default burst | 4.39003 s | 162.85 ms | 412 ms | 100 / 0 |
| SIM_RAMP_MS=11000 | 11.25148 s | 54.83 ms | 179 ms | 300 / 0 |
| Phase 3D settings on loopback | 31.59019 s | 136.88 ms | 1,852 ms | 700 / 0 |
| [Phase 3D public](benchmarks/2026-12-24-railway-direct.md) | 72.94964 s | 12,825.23 ms | 16,005 ms | 1,291 / 207 |

Phase 3D settings use 24 producers, 40 concurrent HTTP requests, 30,000 ms ramp and 1,800 ms polling. Each local SQL audit counted 300 deliveries, payments and matching winners with no duplicate winners, pending offers, residual jobs or final capacity violations. End-state SQL and client counters cannot reconstruct all historical occupancy. The burst finished before a second heartbeat.

Rechecked Railway 04:03–04:07 UTC HTTP logs from the prior run. Grouped 1,291 successful location requests across 100 rider paths with 12–15 successes each. Inter-success log gaps p95 11.597 s, max 16.556 s. These exclude leading/trailing silence. Client p95/max gaps were 11.639/16.548 s vs 5.128/5.195 s locally with matched settings. Successful upstream p95 estimates were 3.770 s for location, 1.496 s for create, 1.317 s for offers, 1.272 s for acceptance and 1.083 s for payment. The client queues behind a shared HTTP cap, starts a synchronized heartbeat wave every five seconds and skips unfinished riders. Upstream latency and queuing can both contribute. The logs identify three connection resets but do not establish the cause. Separate queue wait, wire time, handler time, SQLite contention and event-loop delay before changing concurrency.

## Findings and action order

- **Critical** — No release-blocking violation reproduced in the tested scenarios.
- **High operational risk** — In a local fixture, after acceptance we aged the assigned rider's last fix by 61 s, made a second rider available and ran the worker. The order remained READY with the original rider, null ETA and zero jobs. An accepted assignment has no automatic handoff. The brief requires reassignment of expired offers. Treat accepted work separately. Document operator escalation and reconnect behavior. Avoid automatic reassignment without revocation and custody rules.
- **High performance risk** — The public p95 and skipped slots weaken tracking freshness. First profile the location path and client queue on isolated data. A staggered five-second heartbeat schedule is a candidate for a separate experiment. Preserve the original workload and disclose any changes.
- **Medium** — SQLite synchronous writes, one Node process, in-memory SSE subscribers and token budgets constrain horizontal scaling. The health check runs SELECT 1 and does not establish worker progress or disk writability. Monitor oldest due job, write errors, disk space and reconnects. Persistent synthetic records have no automatic retention policy.
- **Medium** — SSE authorization occurs at connection time. Existing streams have no explicit JWT-expiry cutoff or per-actor open-stream cap. Rate limits govern opens. Consider explicit lifecycle limits and reconnect tests after judging. Keep evaluator provisioning and mock payments isolated from real data and disable evaluation access after judging.
- **Low** — Add success and SSE response schemas to OpenAPI and mark optional accept body consistently. Document straight-line ETA, stage-only delay reasons and single-city coordinate assumptions. The R-tree search box assumes a city away from the longitude wrap boundary.
- **Verification limits** — Dockerfile uses Node 24, persistent /data and gosu to drop privileges. Docker was unavailable for a fresh image build. Reviewed Actions workflow and ran equivalent application checks locally with existing dependencies. No fresh npm ci, hosted CI success, live Gemini rerun or new public load result is claimed here.

## Walkthrough and release

Trace one order from idempotent creation through signed payment, transactional READY enqueue, deferred selection, expiry, acceptance and SSE. Explain why the transaction and unique indexes complement each other, how stale offers differ from stale accepted trips, and how R-tree filtering differs from exact distance. Demonstrate the tool allowlist and explain why the model cannot set status. Quote both the public delivery time and the latency caveats. Before submission verify signed-out repository access, /health, /docs, trial coverage and the evaluator configuration. Preserve the pinned runtime and rollbacks.
