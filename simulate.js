const assert = require("node:assert/strict");
const { randomUUID, createHmac } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const terminal = (s) => s === "DELIVERED" || s === "CANCELLED";
const stages = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];
const round = (n) => Math.round(n * 100) / 100;
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]);
}
class HttpError extends Error {
  constructor(status, code) {
    super(`HTTP ${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}
const transient = (e) =>
  e instanceof HttpError
    ? e.status === 408 || e.status === 429 || e.status >= 500
    : e.name === "TimeoutError" ||
      e.name === "AbortError" ||
      e instanceof TypeError;

async function main() {
  const base = (process.env.BASE || "http://127.0.0.1:3000").replace(/\/$/, "");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(
    new URL(base).hostname,
  );
  const secret = process.env.WEBHOOK_SECRET;
  const manifestPath = process.env.SIM_MANIFEST;
  if (!secret)
    throw Error("Set the mock webhook signing value in the environment.");
  if (
    !local &&
    (!base.startsWith("https://") ||
      process.env.LIVE_TEST_CONFIRM !== "yes" ||
      !manifestPath)
  )
    throw Error(
      "Remote runs need HTTPS, LIVE_TEST_CONFIRM=yes and a private SIM_MANIFEST outside the repository.",
    );
  if (manifestPath) {
    const target = path.resolve(manifestPath);
    const repo = path.resolve(__dirname);
    if (
      target === repo ||
      target.startsWith(repo + path.sep) ||
      fs.existsSync(target)
    )
      throw Error(
        "SIM_MANIFEST must be a new private file outside this repository.",
      );
  }
  const n = Number(process.argv[2] || 200);
  const riderCount = Number(process.env.SIM_RIDERS || 100);
  const producerCount = Number(process.env.SIM_PRODUCERS || (local ? 20 : 48));
  const windowMs = Number(process.env.SIM_WINDOW_MS || 120000);
  const drainMs = Number(process.env.SIM_DRAIN_MS || 120000);
  const rampMs = Number(process.env.SIM_RAMP_MS || 0);
  const pollMs = Number(process.env.SIM_POLL_MS || (local ? 80 : 700));
  const timeoutMs = Number(process.env.SIM_HTTP_TIMEOUT_MS || 15000);
  const heartbeatMode = process.env.SIM_HEARTBEAT_MODE || "wave";
  assert(
    ["wave", "staggered"].includes(heartbeatMode),
    "Invalid heartbeat mode",
  );
  const maxHttp = Number(
    process.env.SIM_HTTP_CONCURRENCY || (local ? 128 : 24),
  );
  for (const [name, value, min, max] of [
    ["orders", n, 1, 500],
    ["riders", riderCount, 1, 500],
    ["producers", producerCount, 1, 128],
    ["window", windowMs, 1000, 600000],
    ["drain", drainMs, 0, 600000],
    ["ramp", rampMs, 0, windowMs],
    ["poll", pollMs, 20, 10000],
    ["HTTP timeout", timeoutMs, 1000, 60000],
    ["HTTP concurrency", maxHttp, 1, 256],
  ])
    assert(
      Number.isInteger(value) && value >= min && value <= max,
      "Invalid " + name,
    );

  // Each remote run is geographically isolated from competition actors.
  // All riders and restaurants are still in one simulated city.
  const near = local
    ? { lat: 25.24, lng: 86.98 }
    : { lat: -60 + Math.random() * 25, lng: -120 + Math.random() * 240 };
  const destination = { lat: near.lat + 0.01, lng: near.lng };
  const runId = randomUUID();
  const start = performance.now();
  const byId = new Map(),
    records = [],
    assigned = new Map();
  const timings = new Map();
  const httpMs = [],
    readyToAssignMs = [],
    heartbeatGaps = [],
    codes = {};
  const transportReasons = {};
  const errors = {},
    unexpected = [];
  let produced = 0,
    pending = 0,
    delivered = 0,
    peak = 0,
    duplicateAssignments = 0;
  let capacityViolations = 0,
    conflicts = 0,
    recovered = 0,
    retries = 0;
  let heartbeatOK = 0,
    heartbeatFailed = 0,
    heartbeatSlots = 0,
    heartbeatSkipped = 0,
    foreignOffers = 0;
  let producerDone = false,
    stop = false,
    heartbeatTimers = [];
  const heartbeatTasks = new Set();
  let deadlineSnapshot,
    lastDelivery = 0,
    cancelled = 0;
  const count = (obj, key) => (obj[key] = (obj[key] || 0) + 1);
  function problem(stage, e) {
    const key = `${stage}: ${e instanceof HttpError ? e.status + " " + e.code : e.name || "Error"}`;
    count(errors, key);
    // Keep raw request/response bodies and bearer tokens out of logs.
    if (unexpected.length < 10) unexpected.push(key);
  }

  // Bound actual simultaneous network operations; location pings jump ahead
  // of polling/production waiters without interrupting in-flight requests.
  let inFlight = 0,
    peakHttp = 0;
  const queues = [[], [], []];
  let releases = 0,
    cooldownUntil = 0,
    throttleDeferrals = 0;
  async function acquire(priority) {
    if (inFlight < maxHttp) {
      inFlight++;
      peakHttp = Math.max(peakHttp, inFlight);
      return;
    }
    await new Promise((resolve) => queues[priority].push(resolve));
  }
  function release() {
    releases++;
    const next =
      queues[0].shift() ||
      (releases % 4 === 0 ? queues[2].shift() : null) ||
      queues[1].shift() ||
      queues[2].shift();
    if (next) next();
    else inFlight--;
  }
  function timingGroup(route) {
    if (route.endsWith("/location")) return "location";
    if (route.endsWith("/offers")) return "offer_poll";
    if (route.endsWith("/accept")) return "accept";
    if (route.endsWith("/status")) return "status";
    if (route === "orders") return "order_create";
    if (route.startsWith("orders/")) return "order_read";
    if (route === "payments/webhook") return "payment";
    return "actors";
  }
  function timingBucket(group) {
    if (!timings.has(group))
      timings.set(group, { total: [], queue: [], cooldown: [], fetch: [] });
    return timings.get(group);
  }
  async function http(route, actor, body, headers = {}) {
    const t = performance.now(); // Includes client queue time.
    await acquire(
      route.endsWith("/location") ? 0 : route.endsWith("/offers") ? 2 : 1,
    );
    const acquired = performance.now();
    let fetchStarted;
    try {
      // Honor shared Retry-After across all workers, not just the one
      // request that received 429. Re-check after a competing 429.
      while (cooldownUntil > performance.now()) {
        const delay = cooldownUntil - performance.now();
        if (cooldownUntil > start + windowMs + drainMs) {
          throttleDeferrals++;
          throw new HttpError(429, "retry_after_exceeds_run_budget");
        }
        await sleep(delay + Math.random() * 200);
      }
      fetchStarted = performance.now();
      const response = await fetch(base + "/api/" + route, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          ...(actor ? { authorization: "Bearer " + actor.token } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      count(codes, String(response.status));
      if (response.status === 429) {
        const header = response.headers.get("retry-after");
        const seconds =
          header !== null && /^\d+(\.\d+)?$/.test(header)
            ? Number(header) * 1000
            : Date.parse(header || "") - Date.now();
        const delay =
          Number.isFinite(seconds) && seconds >= 0
            ? Math.max(1000, seconds)
            : 2000;
        cooldownUntil = Math.max(cooldownUntil, performance.now() + delay);
      }
      const value = await response.json().catch(() => null);
      if (!response.ok)
        throw new HttpError(
          response.status,
          value?.error?.code || "non_json_error",
        );
      if (!value) throw Error("Expected JSON API response");
      return value;
    } catch (e) {
      if (!(e instanceof HttpError)) {
        count(codes, "transport_or_parse_error");
        // Only report technical error classes/codes, never URLs or tokens.
        count(transportReasons, String(e.cause?.code || e.name || "Error"));
      }
      throw e;
    } finally {
      const end = performance.now();
      httpMs.push(end - t);
      for (const key of ["all", timingGroup(route)]) {
        const b = timingBucket(key);
        b.total.push(end - t);
        b.queue.push(acquired - t);
        b.cooldown.push((fetchStarted ?? end) - acquired);
        if (fetchStarted !== undefined) b.fetch.push(end - fetchStarted);
      }
      release();
    }
  }
  async function retry(fn, attempts = 3) {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (!transient(e) || i + 1 === attempts) throw e;
        retries++;
        await sleep(150 * 2 ** i + Math.random() * 100);
      }
    }
  }
  const get = (rec) => retry(() => http("orders/" + rec.id, rec.customer));
  // Idempotency keys are stable even if the create response is lost.
  async function create(rec, restaurant) {
    return retry(() =>
      http(
        "orders",
        rec.customer,
        {
          restaurant_id: restaurant.id,
          total: 100,
          delivery_location: destination,
        },
        { "Idempotency-Key": rec.key },
      ),
    );
  }
  // On a lost payment response, the original event ID is reused and the
  // durable paid flag is read before treating a 409 as success.
  async function pay(rec) {
    return retry(async () => {
      const body = {
        id: rec.eventId,
        type: "payment.succeeded",
        data: { order_id: rec.id, amount: 100 },
      };
      const t = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", secret)
        .update(t + "." + JSON.stringify(body))
        .digest("hex");
      try {
        return await http("payments/webhook", null, body, {
          "X-Signature": "t=" + t + ",v1=" + signature,
        });
      } catch (e) {
        if (e.status === 409 || transient(e)) {
          const actual = await get(rec);
          if (actual.paid) return actual;
        }
        throw e;
      }
    });
  }
  async function advance(rec, actor, status) {
    return retry(async () => {
      try {
        return {
          value: await http("orders/" + rec.id + "/status", actor, { status }),
          exact: true,
        };
      } catch (e) {
        if (e.status === 409 || transient(e)) {
          const actual = await get(rec);
          if (
            stages.indexOf(actual.status) >= stages.indexOf(status) &&
            stages.indexOf(status) >= 0
          )
            return { value: actual, exact: actual.status === status };
        }
        throw e;
      }
    });
  }

  let manifest;
  function saveManifest() {
    if (!manifestPath || !manifest) return;
    const temporary = manifestPath + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(manifest), { mode: 0o600 });
    fs.renameSync(temporary, manifestPath);
  }
  const {
    riders,
    customers,
    restaurants: [restaurant],
  } = await http("eval/actors", null, {
    riders: riderCount,
    customers: n,
    restaurants: 1,
    near,
    rider_capacity: 2,
  });
  for (const customer of customers)
    records.push({
      customer,
      key: randomUUID(),
      eventId: randomUUID(),
      id: null,
      readyAt: null,
      assignedAt: null,
      state: "NEW",
      waiting: false,
    });
  manifest = { base, runId, near, destination, riders, restaurant, records };
  saveManifest();

  function markWaiting(rec, value) {
    if (rec.waiting === value) return;
    rec.waiting = value;
    pending += value ? 1 : -1;
  }
  function recordWinner(rec, actor, value, reconciled) {
    if (value.rider_id !== actor.id) {
      duplicateAssignments++;
      throw Error("Acceptance response has a different rider");
    }
    const previous = assigned.get(rec.id);
    if (previous) {
      if (!reconciled || previous !== actor.id) duplicateAssignments++;
      if (previous !== actor.id)
        throw Error("Two different riders observed for one order");
    } else {
      assigned.set(rec.id, actor.id);
      rec.riderId = actor.id;
      rec.assignedAt = value.status === "READY" ? value.changed : null;
      if (reconciled) recovered++;
    }
    markWaiting(rec, false);
    rec.state = value.status;
    saveManifest();
  }

  // Heartbeats have their own timer and are not blocked by order producers
  // or offer processing. At most one ping per rider can be in flight.
  const lastPing = new Map(),
    pingInFlight = new Set();
  const successfulPings = new Map();
  function heartbeat(cohort) {
    if (stop) return;
    heartbeatSlots += cohort.length;
    const batch = cohort.filter((a) => !pingInFlight.has(a.id));
    heartbeatSkipped += cohort.length - batch.length;
    for (const a of batch) pingInFlight.add(a.id);
    const current = Promise.allSettled(
      batch.map(async (a) => {
        try {
          await http("riders/" + a.id + "/location", a, {
            lat: near.lat + Math.random() * 0.005,
            lng: near.lng,
          });
          const now = performance.now();
          if (lastPing.has(a.id)) heartbeatGaps.push(now - lastPing.get(a.id));
          lastPing.set(a.id, now);
          heartbeatOK++;
          successfulPings.set(a.id, (successfulPings.get(a.id) || 0) + 1);
        } catch (e) {
          heartbeatFailed++;
          problem("heartbeat", e);
        } finally {
          pingInFlight.delete(a.id);
        }
      }),
    );
    heartbeatTasks.add(current);
    current.then(() => heartbeatTasks.delete(current));
  }
  if (heartbeatMode === "wave") {
    heartbeat(riders);
    heartbeatTimers.push(setInterval(() => heartbeat(riders), 5000));
  } else {
    // Every rider still has a five-second period, with its own fixed phase.
    // No overlapping pings for a rider, no catch-up bursts.
    riders.forEach((a, i) => {
      const cohort = [a];
      heartbeatTimers.push(
        setTimeout(
          () => {
            if (stop) return;
            heartbeat(cohort);
            heartbeatTimers.push(setInterval(() => heartbeat(cohort), 5000));
          },
          Math.floor((i * 5000) / riders.length),
        ),
      );
    });
  }
  const progressTimer = setInterval(
    () =>
      console.log(
        JSON.stringify({
          progress: true,
          elapsed_s: round((performance.now() - start) / 1000),
          produced,
          assigned: assigned.size,
          delivered,
          pending,
          requests: httpMs.length,
          errors,
        }),
      ),
    10000,
  );
  const snapshotTimer = setTimeout(
    () => {
      deadlineSnapshot = {
        produced,
        assigned: assigned.size,
        delivered,
        requests: httpMs.length,
      };
    },
    Math.max(0, windowMs - (performance.now() - start)),
  );
  const hardTimer = setTimeout(
    () => {
      stop = true;
    },
    Math.max(0, windowMs + drainMs - (performance.now() - start)),
  );

  async function produce(rec, index) {
    if (rampMs)
      await sleep(
        Math.max(0, start + (rampMs * index) / n - performance.now()),
      );
    if (stop || performance.now() - start >= windowMs) return;
    try {
      const o = await create(rec, restaurant);
      rec.id = o.id;
      rec.state = o.status;
      byId.set(o.id, rec);
      saveManifest();
      await pay(rec);
      await advance(rec, restaurant, "ACCEPTED");
      // Register the order before READY; an offer may arrive before the
      // producer receives the READY response over the network.
      markWaiting(rec, true);
      const ready = await advance(rec, restaurant, "READY");
      if (
        ready.exact &&
        ready.value.status === "READY" &&
        ready.value.rider_id === null
      )
        rec.readyAt = ready.value.changed;
      if (rec.state !== "DELIVERED" && !assigned.has(rec.id))
        rec.state = "READY";
      produced++;
      saveManifest();
    } catch (e) {
      problem("produce", e);
      if (rec.id && !terminal(rec.state)) {
        try {
          const actual = await get(rec);
          rec.state = actual.status;
          if (actual.status === "READY") {
            markWaiting(rec, !actual.rider_id && !assigned.has(rec.id));
          } else if (["PLACED", "ACCEPTED"].includes(actual.status)) {
            await http("orders/" + rec.id + "/status", rec.customer, {
              status: "CANCELLED",
            });
            rec.state = "CANCELLED";
            markWaiting(rec, false);
            cancelled++;
          }
        } catch (cleanupError) {
          problem("producer_cleanup", cleanupError);
        }
        saveManifest();
      }
    }
  }

  async function claim(actor, f) {
    const rec = byId.get(f.order_id);
    if (!rec) {
      foreignOffers++;
      return null;
    } // never touch another run
    let value;
    try {
      value = await http(
        "riders/" + actor.id + "/offers/" + f.offer_id + "/accept",
        actor,
        {},
      );
      recordWinner(rec, actor, value, false);
    } catch (e) {
      if (e.status === 409 || transient(e)) {
        if (e.status === 409) conflicts++;
        // Never blindly retry a stale offer. Reconcile a possibly lost
        // success response; otherwise fetch a fresh inbox next iteration.
        const actual = await get(rec);
        if (actual.rider_id !== actor.id || terminal(actual.status))
          return null;
        recordWinner(rec, actor, actual, true);
      } else {
        throw e;
      }
    }
    return rec;
  }
  async function deliver(actor, rec) {
    try {
      if (rec.state !== "PICKED_UP") await advance(rec, actor, "PICKED_UP");
      await advance(rec, actor, "DELIVERED");
      rec.state = "DELIVERED";
      delivered++;
      lastDelivery = performance.now();
      saveManifest();
    } catch (e) {
      problem("deliver", e);
      // Reconcile unknown responses before the rider can accept again.
      try {
        const actual = await get(rec);
        rec.state = actual.status;
        if (actual.status === "DELIVERED") {
          delivered++;
          lastDelivery = performance.now();
        }
      } catch (readError) {
        problem("delivery_reconcile", readError);
      }
      saveManifest();
    }
  }

  async function riderLoop(actor, index) {
    await sleep(Math.floor((index * pollMs) / riderCount));
    while (!stop) {
      if (
        producerDone &&
        (delivered + cancelled === n ||
          (pending === 0 &&
            !records.some(
              (r) => r.id && (r.state === "READY" || r.state === "PICKED_UP"),
            )))
      )
        return;
      // Serial batches per rider prevent ambiguous client-side overlap.
      const active = records.filter(
        (r) => assigned.get(r.id) === actor.id && !terminal(r.state),
      );
      if (active.length) {
        await Promise.all(active.map((r) => deliver(actor, r)));
        if (active.some((r) => !terminal(r.state))) await sleep(pollMs);
        continue;
      }
      if (pending <= 0) {
        await sleep(pollMs);
        continue;
      }
      try {
        const { offers } = await http("riders/" + actor.id + "/offers", actor);
        if (offers.length > actor.capacity) capacityViolations++;
        const results = await Promise.allSettled(
          offers.slice(0, actor.capacity).map((f) => claim(actor, f)),
        );
        for (const result of results)
          if (result.status === "rejected") problem("claim", result.reason);
        const winners = results
          .filter((v) => v.status === "fulfilled" && v.value)
          .map((v) => v.value);
        if (winners.length > actor.capacity) capacityViolations++;
        peak = Math.max(peak, winners.length);
        await Promise.all(winners.map((rec) => deliver(actor, rec)));
        if (!winners.length) await sleep(pollMs);
      } catch (e) {
        problem("inbox", e);
        await sleep(pollMs);
      }
    }
  }

  try {
    let cursor = 0;
    const producers = Promise.all(
      Array.from({ length: Math.min(n, producerCount) }, async () => {
        while (!stop && performance.now() - start < windowMs && cursor < n) {
          const i = cursor++;
          await produce(records[i], i);
        }
      }),
    ).then(() => {
      producerDone = true;
    });
    await Promise.all([producers, ...riders.map(riderLoop)]);
  } finally {
    stop = true;
    clearTimeout(hardTimer);
    clearTimeout(snapshotTimer);
    for (const timer of heartbeatTimers) clearTimeout(timer);
    clearInterval(progressTimer);
    await Promise.allSettled([...heartbeatTasks]);
  }

  for (const rec of records)
    if (
      rec.readyAt !== null &&
      rec.assignedAt !== null &&
      rec.assignedAt >= rec.readyAt
    )
      readyToAssignMs.push(rec.assignedAt - rec.readyAt);
  const elapsed = lastDelivery
    ? lastDelivery - start
    : performance.now() - start;
  const final = {
    run_id: runId,
    target: n,
    riders: riderCount,
    producer_workers: producerCount,
    max_http_concurrency: maxHttp,
    observed_http_concurrency: peakHttp,
    window_ms: windowMs,
    ramp_ms: rampMs,
    delivered,
    assigned: assigned.size,
    produced,
    within_window: deadlineSnapshot || {
      produced,
      assigned: assigned.size,
      delivered,
      requests: httpMs.length,
    },
    completed_within_window: delivered === n && elapsed <= windowMs,
    elapsed_ms: round(elapsed),
    throughput_orders_per_s:
      elapsed > 0 ? round((delivered * 1000) / elapsed) : 0,
    requests: httpMs.length,
    http_p95_ms: percentile(httpMs, 0.95),
    http_timings: Object.fromEntries(
      [...timings].map(([group, b]) => [
        group,
        {
          samples: b.total.length,
          fetch_samples: b.fetch.length,
          total_p95_ms: percentile(b.total, 0.95),
          client_queue_p95_ms: percentile(b.queue, 0.95),
          cooldown_p95_ms: percentile(b.cooldown, 0.95),
          fetch_and_parse_p95_ms: percentile(b.fetch, 0.95),
        },
      ]),
    ),
    assignment_samples: readyToAssignMs.length,
    assignment_p50_ms: percentile(readyToAssignMs, 0.5),
    assignment_p95_ms: percentile(readyToAssignMs, 0.95),
    assignment_max_ms: readyToAssignMs.length
      ? Math.max(...readyToAssignMs)
      : null,
    max_observed_active_per_rider: peak,
    duplicate_assignments: duplicateAssignments,
    capacity_violations: capacityViolations,
    offer_conflicts: conflicts,
    reconciled_accepts: recovered,
    transient_retries: retries,
    throttle_deferrals: throttleDeferrals,
    heartbeat_mode: heartbeatMode,
    heartbeat_slots: heartbeatSlots,
    heartbeat_success: heartbeatOK,
    heartbeat_failed: heartbeatFailed,
    heartbeat_riders_with_success: successfulPings.size,
    heartbeat_min_successes_per_rider: Math.min(
      ...riders.map((a) => successfulPings.get(a.id) || 0),
    ),
    heartbeat_skipped: heartbeatSkipped,
    heartbeat_gap_p95_ms: percentile(heartbeatGaps, 0.95),
    heartbeat_gap_max_ms: heartbeatGaps.length
      ? round(Math.max(...heartbeatGaps))
      : null,
    cancelled,
    open_known_orders: records.filter((r) => r.id && !terminal(r.state)).length,
    orders_without_recorded_id: records.filter((r) => !r.id).length,
    foreign_offers_ignored: foreignOffers,
    response_codes: codes,
    transport_reasons: transportReasons,
    errors,
    unexpected,
  };
  console.log(JSON.stringify(final));
  if (
    !final.completed_within_window ||
    duplicateAssignments ||
    capacityViolations ||
    final.open_known_orders ||
    cancelled ||
    produced !== n ||
    foreignOffers
  )
    process.exitCode = 1;
}
if (require.main === module)
  main().catch((e) => {
    console.error(
      "Simulator failed:",
      e instanceof HttpError ? e.message : e.name,
    );
    process.exitCode = 1;
  });
module.exports = { percentile };
