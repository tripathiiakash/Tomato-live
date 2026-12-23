# Tomato Live

A single-city dispatch API. Follow a paid order from a kitchen to a rider, watch its ETA change and ask what is holding it up.

## Run locally

Use Node 24.24 or compatible Node 24 with node:sqlite and R*Tree. Run these commands from this directory.

~~~sh
npm ci --ignore-scripts
npm test
npm run test:recovery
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
  API --> Router[Intent classifier]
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
- Fixed windows per minute. Support 60 per identity, actor batches 30 per client IP, other routes 3000 per identity or unauthenticated IP per route. Limits reset on restart.

## Deployment

The competition backend is deployed on Railway while AWS account activation is pending. Public API: https://tomato-api-production-7042707a.up.railway.app. Open [Swagger UI](https://tomato-api-production-7042707a.up.railway.app/docs/) or [health](https://tomato-api-production-7042707a.up.railway.app/health). The app uses one replica and a 500 MB persistent volume at /data. The service is pinned to a verified application revision; subsequent documentation and test-only commits do not automatically deploy. Docker initializes the mounted directory as root, then uses gosu to execute Node as the unprivileged node user. The same container can be deployed on AWS with persistent EBS storage after access is resolved.

Use a single always-on Docker web service. Mount writable persistent storage at /data owned by the node user, expose the platform PORT, use /health, enable HTTPS and disable proxy buffering for SSE. Set JWT_SECRET to an independent random value, EVAL_ENABLED=true and WEBHOOK_SECRET to the organizer's specified test value in the hosting settings. Never reuse these evaluation settings for real orders. Only synthetic data belongs on this deployment. Disable eval after judging. Use BASE=https://your-host and matching WEBHOOK_SECRET for remote client scripts. Run demo.js and simulate.js 300 on separate clean staging instances. Verify restart during a pending offer and stream reconnect. Inspect public docs, health and repository access from a signed-out session. Submit only after testing the actual URL.

## Public smoke checks (23 December 2026)

Functional HTTP checks on the Railway HTTPS URL passed: access control, validation, six concurrent idempotent creates, payment gating/signatures/replays, legal transitions, nearest rider, real expiry and reassignment (~34.6 s observed from READY through polling and network), one winner among eight concurrent accepts, SSE location/status updates (ETA 413 s to 264 s in the synthetic route), both grounded support routes, and cancellation. A separate test verified two concurrent active orders per rider, the third waiting for capacity, and offline exclusion after 60 seconds followed by reconnection. A real same-revision redeployment preserved the delivered order and its existing customer JWT. The classifier is local; The admin-only delay endpoint was also verified live. Gemini-backed tool selection remains a separate milestone. A live 300-order run of the initial burst simulator stopped on a 409 offer_unavailable response before recording a completed benchmark. This shows the simulator must accept while orders arrive, maintain independent five-second pings, and handle expired/reoffered work. The 300-order target is not yet verified on the public service.

The smoke runners repeat these scenarios against an **isolated synthetic-only** service. They create real synthetic data over the configured public URL. Do not run on an actual production database. Set BASE, WEBHOOK_SECRET (the mock evaluation secret), and LIVE_TEST_CONFIRM=yes in your shell. Then run:

~~~sh
node scripts/live-smoke.cjs
node scripts/live-capacity.cjs
~~~

To test persistence, optionally set PERSISTENCE_FILE to a **new private file outside the repository** before running live-smoke. Redeploy the same app on the same volume, then run `node scripts/live-smoke.cjs --verify-persistence` with the same variables and file. The file contains a temporary customer token; never publish it and remove it after the check. The runners have bounded HTTP waits and use randomized synthetic locations separate from the simulator's standard location. Tests may leave synthetic orders if interrupted; use a dedicated database for repeated full simulator runs. Never generate real payment events. The test-only scripts were syntax checked; the recorded functional checks used their equivalent initial versions.

## Measured locally

Node 24.24, local HTTP, file-backed SQLite, 20 client lanes, 100 riders, capacity two, simulated immediate deliveries. Latest paired runs below, from a repeat local check. Request p95 covers all HTTP calls including polling, not dispatch latency.

| Orders | Calls | Wall time | p95 | Max active/rider | Duplicate assignments observed |
|---|---|---|---|---|---|
| 200 | 1801 | 1.321 s | 24 ms | 2 | 0 |
| 300 | 3001 | 2.508 s | 22 ms | 2 | 0 |

The second run filled 200 slots before releasing them, then delivered the remaining 100. These are burst tests. They do not establish sustained city throughput, remote latency or official results. test.js uses a real HTTP server and in-memory database, forces expiration in storage, and races 20 accepts for one offer. CI configuration and Docker image require external verification.

The recovery test launches a separate server against a temporary file-backed database, abruptly stops it twice, checks the original offer and payment state, waits for a genuine 30-second expiration, verifies reassignment and checks the delivered state after a second restart. This passed locally.
