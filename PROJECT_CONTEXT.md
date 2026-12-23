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

Black-box smoke checks passed over HTTPS: health and OpenAPI, ownership/validation/idempotency, payment signature/staleness/replay gate, nearest offer, real 30-second expiry (34.6 s from READY observed with network and polling), 1 winner from 8 accept attempts, SSE with updated location/status and ETA 413 -> 264 seconds, grounded support answers, cancel/deliver, capacity of 2 (third assigned only after delivery), 60-second offline detection and reconnect. Delivered status and original customer authorization survived redeployment. Runtime monitoring dashboard includes CPU, memory, volume usage and HTTP 5xx responses. The initial 300-order live simulation aborted on 409 offer_unavailable before the final benchmark; no live throughput or p95 claim is valid. Improve the simulator to accept concurrently with order production, run an independent five-second heartbeat, and retry by polling fresh offers after conflicts. The admin-only delay endpoint was verified live with a temporary token. Because the Railway connector only returns variable names, the JWT signing secret was rotated during test cleanup, intentionally invalidating earlier synthetic tokens. Gemini integration remains pending. No private secrets or tokens are stored in Git.

## Next actions

- Completed: Railway persistent HTTPS deployment and same-revision redeployment persistence check. AWS case 179804287900264 is open; AWS migration remains separate.
- Run the evaluator-shaped two-minute simulator with independent five-second rider pings.
- Confirm the request payloads and response behavior against any additional official examples.
- Add model-backed AI tool selection, authorization, evidence validation, fallback handling and a question evaluation suite.
- Strengthen the concurrency tests and add dispatch/stream latency instrumentation.
- Consider route batching and surge-aware scheduling after the mandatory contract passes.
- Record actual results and limitations before submission.

## Scope and safeguards

Only synthetic evaluation data belongs on the public service. Use independent secrets in the deployment environment and enable actor creation only for evaluation. Keep the database, private tokens, personal notes and logs containing location data out of Git. Never reuse the evaluation signing secret for real payments.

The original local prototype is preserved as a fallback. Architecture changes need to be supported by the same black-box tests. Document measured evidence, including failures and limitations.
