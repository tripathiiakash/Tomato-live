# Phase 3D — public evaluator-shaped benchmark, 24 December 2026

## Scope and method

Repository owner's Windows PowerShell, Node 24.12.0, simulator checkout `da46629`, deployed runtime `e0d257f` (Railway deployment `d443bba1-3981-4009-bd13-e23814c8991b`). Same simulator settings as the [Phase 2A direct-network run](2026-12-23-railway-direct.md): 300 synthetic orders, 100 riders, capacity two, 24 producers, at most 40 HTTP requests in flight, 30 s ramp, 1.8 s poll, five-second heartbeat timer and 120 s workload window. Immediate simulated pickup/delivery, not real driving time. A new private manifest was used. The initial attempted launch failed before any matching HTTP requests; the successful run followed a fresh PowerShell configuration and HTTP 200 health probe. No runtime change was made.

The timing is the owner's client measurement through last delivery. Client HTTP p95 includes the client's semaphore queue and network time. READY-to-accept samples use server timestamps. Public safety counters are observed by the client; the independent manifest readback confirms the final state and expected rider, not the entire historical SQL event stream.

## Comparison with the earlier public baseline

| Metric | Phase 2A | Phase 3D |
| --- | ---: | ---: |
| Delivered within 120 s | 300/300 | 300/300 |
| Elapsed to last delivery | 95.6722 s | 72.94964 s |
| Deadline margin | 24.3278 s | 47.05036 s |
| Throughput | 3.14 orders/s | 4.11 orders/s |
| READY-to-accept p50 | 5.529 s | 4.310 s |
| READY-to-accept p95 | 19.944 s | 16.005 s |
| READY-to-accept max | 25.518 s | 18.711 s |
| Assignment samples | 300 | 300 |
| Client HTTP p95 | 9,176.88 ms | 12,825.23 ms |
| HTTP requests | 4,901 | 4,224 |
| HTTP 200 / 502 / 429 | 4,901 / 0 / 0 | 4,221 / 3 / 0 |
| Transient retries / throttle deferrals | 0 / 0 | 1 / 0 |
| Offer conflicts / reconciled accepts | 0 / 0 | 0 / 0 |
| Observed duplicates / capacity violations | 0 / 0 | 0 / 0 |
| Observed peak active per rider | 2 | 2 |
| Heartbeat successes / skipped slots | 1,952 / 48 | 1,291 / 207 |
| Heartbeat gap p95 | 6.73961 s | 11.63899 s |
| Heartbeat gap max | 11.15757 s | 16.54828 s |
| Final independent audit | 300 delivered | 300 delivered |

Completion improved by 23.75%; throughput based on reported rounded rates increased by about 30.9%; assignment p95 fell 19.75%. However, HTTP p95 increased 39.76%, heartbeat p95 gap increased 72.70%, and skipped slots rose from 2.4% to 13.8% (48/2,000 vs 207/1,500). This is one public run per revision under similar client settings, not a controlled attribution of improvement to a specific code optimization. The controlled local Phase 3B-to-3C study (three alternating runs each) separately improved median completion from 3.955 s to 3.437 s, HTTP p95 from 194.16 ms to 151.83 ms and assignment p95 from 382 ms to 282 ms. Local timings are not comparable to WAN performance.

## Independent Railway corroboration

Aggregate telemetry for 04:03–04:07 UTC (09:33–09:37 IST), all on the intended deployment:

- 4,822 HTTP 200 and three HTTP 502 = 4,825 requests: exactly 4,224 timed simulator requests + 600 successful order reads during the audit + one successful health check.
- 300 successful creates, one failed create request, one successful actor registration; 1,291 successful location posts and two failed location posts. Client reports one transient retry and no errors preventing completion. No HTTP 429, 409, transport/parse error in the client summary, or Railway application error-level log.
- All three 502s have the Railway upstream error `connection reset by peer` (reported durations 3,181, 3,632 and 3,666 ms). This identifies an upstream connection failure, not its underlying cause. No app-generated JSON error or rate limit was observed. No evidence supports increasing quotas or changing payment/dispatch constraints.
- Railway upstream-response p95 estimate about 1,498 ms (successful-only about 1,488 ms; includes the audit and health check). The earlier successful-only estimate was about 532 ms; differing request mixes and network conditions limit interpretation. Do not subtract unrelated p95 values to infer queue time.
- 60 s sampled peak memory about 69.07 MiB (500 MB configured), CPU about 0.041 cores (1 core configured). These coarse samples do not establish instantaneous saturation or absence of short-lived stalls. No evidence of a different deployment in the request logs.

The independent manifest audit returned 300 known unique IDs, all DELIVERED, zero unexpected riders and read failures; no cleanup mutations were necessary, zero known open orders, zero records without IDs and zero foreign offers ignored. Synthetic history is retained; riders age out after the last heartbeat under the 60-second offline rule. No private manifest, tokens, coordinates, or payment secrets are included here.

## Acceptance and limitations

**Phase 3D timed workload and observed correctness gates passed.** The three recoverable 502s and degraded heartbeat/HTTP tail latency remain documented reliability findings. The timer runs independently every five seconds and prioritizes location requests, but the shared bounded HTTP pool waits for in-flight work; it skips a rider slot rather than overlapping a ping. All observed successful inter-ping gaps were below the 60 s offline threshold, but this aggregate does not prove every rider stayed online during the whole run or establish a five-second delivery SLA. Neither this test nor the local benchmarks establishes an official competition score, production uptime, sustained 50,000 orders/day, or proof of zero historical database violations under arbitrary concurrency.

Freeze major feature development on `e0d257f`. Phase 4A should independently audit evaluator contract coverage, state/payment/ownership boundaries, SQL atomicity and expiry/restart recovery, batching/surge/limiting, SSE and genuine AI support, docs/CI and deployment continuity. Investigate tail latency by distinguishing client queue time, server processing and upstream resets with bounded, non-secret measurements; prioritize fixes only for demonstrated issues. Keep existing trial hosting, rollback `c09bb1f`, persistent storage and all safety guards; do not repeat full public loads for cosmetic metrics. The official evaluator and judging window remain external to this test.

See [aggregate evidence](2026-12-24-railway-direct.json) and [guarded benchmark instructions](../../README.md#authorized-remote-benchmark).
