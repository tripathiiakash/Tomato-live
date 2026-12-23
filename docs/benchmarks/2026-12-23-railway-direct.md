# Direct-network public benchmark — 23 December 2026

**Result: the 300-order / 100-rider timed dispatch workload passed.** This is a synthetic, single-run benchmark with immediate simulated pickup and delivery, not an official evaluator result, a sustained 50,000-orders/day measurement, or a production latency SLA.

## Environment and provenance

- Public service: [Railway health](https://tomato-api-production-7042707a.up.railway.app/health), pinned runtime revision `7ccb1cd0f974a3ba0142f5547defc98c6cbbbbf3`.
- Repository owner's Windows PowerShell client, Node.js 24.12.0, clean main checkout after pull. Simulator revision `b84e2c5b5d6c1a922505c3eb9433a3ca8c1555ef`.
- 300 synthetic orders, 100 riders, capacity two, 24 producer workers, max 40 in-flight HTTP calls, requested 30-second ramp, 1.8-second rider polling interval and five-second heartbeat timer. No extra drain deliveries counted as timed successes.
- [Aggregate evidence (JSON)](2026-12-23-railway-direct.json) transcribes the owner's terminal summaries without private actor tokens, manifest, coordinates, order IDs or signing values. Independent Railway aggregate HTTP logs corroborate counts, not the private per-order manifest or individual timing samples.

## Acceptance evidence

| Check | Observation |
|---|---|
| Within 120 seconds | 300 produced, assigned and delivered; last delivery at 95.6722 s; 24.3278 s remaining |
| Throughput | 3.14 orders/s through last delivery; 2.50 orders/s across the full 120-second window |
| Concurrency | Zero observed duplicate assignments or capacity violations; peak observed active batch two per rider |
| Request outcomes | 4,901 HTTP 200 responses; no conflicts, retries, throttling deferrals or transport errors |
| Assignment duration | 300 samples, p50 5.529 s, p95 19.944 s, max 25.518 s |
| Client request duration | HTTP p95 9.17688 s (includes client-side queueing) |
| Rider location updates | 1,952 successful heartbeat calls; 48 scheduled rider slots skipped because work was still pending; 97.6% successful of those 2,000 opportunities |
| Heartbeat completion gaps | p95 6.73961 s, max 11.15757 s; timer targets five seconds but actual completions vary |
| Synthetic cleanup | Independent client post-run reads: 300 unique known IDs, all DELIVERED, zero unexpected riders and read failures, no newly cancelled or delivered orders |

The simulator reported no unrecorded order IDs, unresolved open known orders or foreign offers. There was no need for the mutating cleanup option. The terminal orders remain as synthetic history, and the unused test riders become ineligible following the configured 60-second offline window. The private manifest was not uploaded or inspected here; remove it locally after the successful audit.

## Railway cross-check

Aggregate edge HTTP logs for 17:50–18:03:40 UTC showed 300 successful POST /api/orders, 600 successful GET /api/orders/*, and 5,501 HTTP 200 responses with no other returned status buckets. This matches the simulator's 4,901 responses plus two read-only passes over 300 orders by the audit script. Successful upstream-response p95 in the window was approximately 532 ms. This is a different metric from client p95: it does not directly isolate network latency or per-order assignment time. The large gap is evidence that client queueing/network/request-path overhead matters, not proof that the backend is free of bottlenecks.

## Reproduce safely

Use only the authorized synthetic evaluation service and configure the scoring webhook signing value privately. See [README remote benchmark instructions](../../README.md#authorized-remote-benchmark). The owner's run used the following non-secret settings:

~~~powershell
$env:BASE = "https://tomato-api-production-7042707a.up.railway.app"
$env:LIVE_TEST_CONFIRM = "yes"
# Configure WEBHOOK_SECRET privately.
$env:SIM_MANIFEST = Join-Path $env:TEMP "tomato-sim-$([guid]::NewGuid()).json"
$env:SIM_PRODUCERS = "24"
$env:SIM_HTTP_CONCURRENCY = "40"
$env:SIM_RAMP_MS = "30000"
$env:SIM_POLL_MS = "1800"
node simulate.js 300
node scripts/sim-audit.cjs "$env:SIM_MANIFEST"
~~~

If audit succeeds, remove the private manifest and unset the signing value. Do not repeat the public workload simply to accumulate benchmark numbers or consume trial resources; run local regressions first.

## Decision

Phase 2A's timed workload and observed safety gates are complete. Proceed to Phase 2B on the preserved runtime baseline with a genuine model selecting allowlisted authorized read tools, deterministic evidence-based status/ETA/delay facts, bounded provider latency and a local fallback. The live assignment tail and heartbeat timing remain explicit optimization targets; neither the 5-second ping timer nor this run guarantees strict 5-second delivery of every ping. The official evaluator and production-scale load have not been run. No infrastructure or dispatch safety constraint was changed for this benchmark.
