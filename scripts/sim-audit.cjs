// Audit only synthetic orders recorded in a private run manifest. Explicit
// opt-in to closing early-stage or assigned orders; never delete history.
const fs = require("node:fs");
const path = require("node:path");
const file = path.resolve(process.argv[2] || ".");
const repo = path.resolve(__dirname, "..");
if (
  file === repo ||
  file.startsWith(repo + path.sep) ||
  !fs.statSync(file).isFile()
)
  throw Error("Supply a private manifest outside the repository");
const m = JSON.parse(fs.readFileSync(file));
const close = process.argv.includes("--close-known");
const url = new URL(m.base);
if (
  url.protocol !== "https:" &&
  !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
)
  throw Error("Remote audit requires HTTPS");
const riders = new Map(m.riders.map((a) => [a.id, a]));
const known = m.records.filter((r) => r.id),
  byId = new Map(known.map((r) => [r.id, r]));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = {};
let throttleUntil = 0;
const auditDeadline = Date.now() + 180000;
let failures = 0,
  unexpectedRider = 0,
  cancelled = 0,
  finished = 0;
async function api(route, actor, body) {
  for (let j = 0; j < 3; j++)
    try {
      while (throttleUntil > Date.now()) {
        if (throttleUntil > auditDeadline)
          throw Error("Retry-After exceeds audit budget");
        await sleep(
          Math.min(30000, throttleUntil - Date.now()) + Math.random() * 200,
        );
      }
      if (Date.now() > auditDeadline)
        throw Error("Audit time budget exhausted");
      const res = await fetch(m.base + "/api/" + route, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer " + actor.token,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });
      if (res.status === 429) {
        const value = res.headers.get("retry-after");
        const seconds =
          value !== null && /^\d+(\.\d+)?$/.test(value)
            ? Number(value) * 1000
            : Date.parse(value || "") - Date.now();
        const delay =
          Number.isFinite(seconds) && seconds >= 0
            ? Math.max(1000, seconds)
            : 3000;
        throttleUntil = Math.max(throttleUntil, Date.now() + delay);
      }
      if (!res.ok) {
        const e = Error("HTTP " + res.status);
        e.status = res.status;
        throw e;
      }
      return await res.json();
    } catch (e) {
      if (j === 2 || (e.status && e.status < 500 && e.status !== 429)) throw e;
      await sleep(500 * (j + 1));
    }
}
const read = (r) => api("orders/" + r.id, r.customer);
async function setStatus(r, actor, status) {
  try {
    return await api("orders/" + r.id + "/status", actor, { status });
  } catch (e) {
    const now = await read(r);
    if (now.status === status) return now;
    throw e;
  }
}
async function work(items, fn, limit = 8) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (; i < items.length;) {
        const item = items[i++];
        await fn(item);
      }
    }),
  );
}
async function finish(r, o) {
  const rider = riders.get(o.rider_id);
  if (!rider) throw Error("Refusing non-manifest rider");
  if (o.status === "READY") o = await setStatus(r, rider, "PICKED_UP");
  if (o.status === "PICKED_UP") {
    await setStatus(r, rider, "DELIVERED");
    finished++;
  }
}
(async () => {
  const pending = new Set();
  await work(known, async (r) => {
    try {
      const o = await read(r);
      if (close && ["PLACED", "ACCEPTED"].includes(o.status)) {
        await setStatus(r, r.customer, "CANCELLED");
        cancelled++;
      } else if (close && ["READY", "PICKED_UP"].includes(o.status)) {
        if (o.rider_id) await finish(r, o);
        else pending.add(r.id);
      }
    } catch {
      /* Final read below reports unresolved orders. */
    }
  });
  // If dispatch has not assigned an exact known order, briefly resume only
  // the synthetic rider pool. Never accept an offer for an unknown order.
  if (close && pending.size) {
    const deadline = Date.now() + 90000;
    while (pending.size && Date.now() < deadline) {
      await work(
        [...riders.values()],
        async (a) => {
          try {
            await api("riders/" + a.id + "/location", a, m.near);
          } catch {}
        },
        12,
      );
      await work(
        [...riders.values()],
        async (a) => {
          try {
            const { offers } = await api("riders/" + a.id + "/offers", a);
            for (const f of offers) {
              if (!pending.has(f.order_id)) continue;
              const r = byId.get(f.order_id);
              try {
                await api(
                  "riders/" + a.id + "/offers/" + f.offer_id + "/accept",
                  a,
                  {},
                );
              } catch {}
              const o = await read(r);
              if (o.rider_id === a.id) {
                await finish(r, o);
                pending.delete(r.id);
              }
            }
          } catch {}
        },
        12,
      );
      for (const id of [...pending])
        try {
          const r = byId.get(id),
            o = await read(r);
          if (["DELIVERED", "CANCELLED"].includes(o.status)) pending.delete(id);
          else if (o.rider_id && riders.has(o.rider_id)) {
            await finish(r, o);
            pending.delete(id);
          }
        } catch {}
      if (pending.size) await sleep(1000);
    }
  }
  await work(known, async (r) => {
    try {
      const o = await read(r);
      if (
        o.status === "DELIVERED" &&
        (!riders.has(o.rider_id) || (r.riderId && r.riderId !== o.rider_id))
      )
        unexpectedRider++;
      results[o.status] = (results[o.status] || 0) + 1;
    } catch {
      failures++;
    }
  });
  console.log(
    JSON.stringify({
      known: known.length,
      unique_ids: byId.size,
      server_status_counts: results,
      newly_cancelled: cancelled,
      newly_delivered: finished,
      unexpected_rider: unexpectedRider,
      read_failures: failures,
    }),
  );
  if (
    failures ||
    unexpectedRider ||
    Object.keys(results).some((s) => !["DELIVERED", "CANCELLED"].includes(s))
  )
    process.exitCode = 1;
})();
