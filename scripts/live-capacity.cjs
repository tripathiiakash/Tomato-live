const assert = require("node:assert/strict"),
  { randomUUID, createHmac } = require("node:crypto");
const base = process.env.BASE,
  secret = process.env.WEBHOOK_SECRET,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (
  !base?.startsWith("https://") ||
  !secret ||
  process.env.LIVE_TEST_CONFIRM !== "yes"
) {
  throw new Error(
    "Set BASE=https://..., WEBHOOK_SECRET and LIVE_TEST_CONFIRM=yes for a synthetic-only deployment.",
  );
}
async function api(path, a, b, headers = {}, expected = 200) {
  const r = await fetch(base + "/api/" + path, {
    method: b === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(a ? { authorization: "Bearer " + a.token } : {}),
      ...headers,
    },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(25000),
  });
  const v = await r.json();
  assert.equal(
    r.status,
    expected,
    path + " " + r.status + " " + JSON.stringify(v.error || {}),
  );
  return v;
}
const actors = (p) =>
  api("eval/actors", null, {
    riders: 1,
    customers: 3,
    restaurants: 1,
    near: p,
    rider_capacity: 2,
  });
async function ready(c, r, p) {
  const o = await api(
    "orders",
    c,
    { restaurant_id: r.id, total: 100, delivery_location: p },
    { "Idempotency-Key": randomUUID() },
  );
  const e = {
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
  };
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret)
    .update(t + "." + JSON.stringify(e))
    .digest("hex");
  await api("payments/webhook", null, e, {
    "X-Signature": "t=" + t + ",v1=" + sig,
  });
  await status(o, r, "ACCEPTED");
  await status(o, r, "READY");
  return o;
}
const status = (o, a, status) =>
  api("orders/" + o.id + "/status", a, { status });
const ping = (a, p) => api("riders/" + a.id + "/location", a, p);
const offers = async (a) => (await api("riders/" + a.id + "/offers", a)).offers;
async function until(a, n, timeout = 18000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const f = await offers(a);
    if (f.length >= n) return f;
    await sleep(300);
  }
  throw Error("waiting for " + n + " offers");
}
const accept = (a, f) =>
  api("riders/" + a.id + "/offers/" + f.offer_id + "/accept", a, {});
const deliver = async (o, a) => {
  await status(o, a, "PICKED_UP");
  await status(o, a, "DELIVERED");
};
async function main() {
  const lat = -25 + Math.random() * 15;
  const p = { lat, lng: 73.15 },
    q = { lat: lat + 1, lng: 76.15 };
  const [g, h] = await Promise.all([actors(p), actors(q)]);
  const staleSince = Date.now(),
    a = g.riders[0],
    b = h.riders[0];
  const timer = setInterval(
    () => ping(a, p).catch((e) => console.error("ping", e.message)),
    5000,
  );
  try {
    const all = await Promise.all(
      g.customers.map((c) => ready(c, g.restaurants[0], p)),
    );
    const f = await until(a, 2);
    assert.equal(f.length, 2);
    const wins = await Promise.all(f.map((x) => accept(a, x)));
    assert(wins.every((x) => x.rider_id === a.id));
    assert.equal((await offers(a)).length, 0);
    const missing = all.find((o) => !wins.some((w) => w.id === o.id));
    const read = await api(
      "orders/" + missing.id,
      g.customers[all.indexOf(missing)],
    );
    assert.equal(read.rider_id, null);
    console.log("PASS live capacity: 3 READY, 2 accepted, third unassigned");
    await deliver(wins[0], a);
    const [offer] = await until(a, 1);
    assert.equal(offer.order_id, missing.id);
    const third = await accept(a, offer);
    await Promise.all([deliver(wins[1], a), deliver(third, a)]);
    console.log("PASS capacity released after delivery");
  } finally {
    clearInterval(timer);
  }
  await sleep(Math.max(0, 62000 - (Date.now() - staleSince)));
  const late = await ready(h.customers[0], h.restaurants[0], q);
  await sleep(1500);
  assert.equal((await offers(b)).length, 0);
  console.log("PASS rider silent >60 seconds excluded");
  await ping(b, q);
  const [f] = await until(b, 1);
  assert.equal(f.order_id, late.id);
  await deliver(await accept(b, f), b);
  console.log("PASS rider returning online eligible again");
}
main().catch((e) => {
  console.error("FAIL", e.message);
  process.exitCode = 1;
});
