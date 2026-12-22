# Project context

## Objective

Implement Tomato Live's concurrency-safe order dispatch, real-time tracking, payment verification and order support API. The evaluation contract and live deployment are the priorities.

## Starting architecture

The current prototype is Node.js 24, Express, Zod, JWT, SQLite WAL with R*Tree, durable database jobs, SSE and a local support intent classifier that calls authorized order readers. It is designed for a single server with persistent storage.

The initial GitHub Actions run passed. The public service has not yet been deployed. The SQLite version is retained as a working baseline. A PostgreSQL/PostGIS or Redis investigation may proceed in an isolated branch when there is a concrete benefit and enough time to preserve full contract coverage.

## Current evidence

The latest 22 December 2026 local run passed `npm test`, then `sh bench.sh 200` and `sh bench.sh 300`. In the 300-order burst test, 100 simulated riders with capacity two completed 300 orders in 2.508 seconds, at a peak active count of two per rider. Mixed HTTP p95 was 22 ms. No duplicate assignment was observed. This is an accelerated local simulation, not sustained load or public performance. A separate recovery test passed against a temporary file-backed database with an abrupt process restart, a real 30-second offer expiration, payment replay rejection, reassignment and durable delivered status.

## Next actions

- Establish a persistent, HTTPS-enabled deployment and verify restart recovery.
- Run the evaluator-shaped two-minute simulator with independent five-second rider pings.
- Confirm the request payloads and response behavior against any additional official examples.
- Add model-backed AI tool selection, authorization, evidence validation, fallback handling and a question evaluation suite.
- Strengthen the concurrency tests and add dispatch/stream latency instrumentation.
- Consider route batching and surge-aware scheduling after the mandatory contract passes.
- Record actual results and limitations before submission.

## Scope and safeguards

Only synthetic evaluation data belongs on the public service. Use independent secrets in the deployment environment and enable actor creation only for evaluation. Keep the database, private tokens, personal notes and logs containing location data out of Git. Never reuse the evaluation signing secret for real payments.

The original local prototype is preserved as a fallback. Architecture changes need to be supported by the same black-box tests. Document measured evidence, including failures and limitations.
