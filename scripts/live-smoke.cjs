const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  { randomUUID, createHmac } = require("node:crypto");
const base = process.env.BASE,
  key = process.env.WEBHOOK_SECRET;
if (
  !base?.startsWith("https://") ||
  !key ||
  process.env.LIVE_TEST_CONFIRM !== "yes"
) {
  throw new Error(
    "Set BASE=https://..., WEBHOOK_SECRET and LIVE_TEST_CONFIRM=yes for a synthetic-only deployment.",
  );
}
const persistenceFile = process.env.PERSISTENCE_FILE;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const pass = (name, evidence) => {
  results.push(name);
  console.log("PASS", name, evidence || "");
};
async function api(path, actor, body, expected = 200, headers = {}) {
  const r = await fetch(base + "/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(actor ? { authorization: "Bearer " + actor.token } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  const t = await r.text();
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    throw Error(path + " non-json HTTP " + r.status);
  }
  assert.equal(
    r.status,
    expected,
    path + " HTTP " + r.status + " " + JSON.stringify(v.error || {}),
  );
  if (expected >= 400) assert.equal(typeof v.error.code, "string");
  return v;
}
async function main() {
  assert.equal(
    (await fetch(base + "/health", { signal: AbortSignal.timeout(25000) }))
      .status,
    200,
  );
  const docs = await fetch(base + "/docs/", {
    signal: AbortSignal.timeout(25000),
  });
  assert.equal(docs.status, 200);
  const spec = await (
    await fetch(base + "/openapi.json", { signal: AbortSignal.timeout(25000) })
  ).json();
  for (const p of [
    "/api/orders",
    "/api/orders/{id}/status",
    "/api/riders/{id}/location",
    "/api/riders/{id}/offers/{offerId}/accept",
    "/api/orders/{id}",
    "/api/orders/{id}/track",
    "/api/payments/webhook",
    "/api/eval/actors",
    "/api/support/ask",
  ])
    assert(spec.paths[p], p);
  pass("HTTPS health and OpenAPI contract");
  const p = { lat: -50 + Math.random() * 20, lng: 77.335 },
    dest = { lat: p.lat + 0.011, lng: p.lng };
  const {
    riders: [a, b],
    customers: [c, x],
    restaurants: [r],
  } = await api("eval/actors", null, {
    riders: 2,
    customers: 2,
    restaurants: 1,
    near: p,
    rider_capacity: 2,
  });
  const body = { restaurant_id: r.id, total: 100, delivery_location: dest },
    idem = randomUUID();
  const mk = () => api("orders", c, body, 200, { "Idempotency-Key": idem });
  const copies = await Promise.all(Array.from({ length: 6 }, mk));
  const o = copies[0],
    path = "orders/" + o.id;
  assert(
    copies.every(
      (v) => v.id === o.id && v.status === "PLACED" && v.total === 100,
    ),
  );
  await api(path, x, undefined, 403);
  await api(path, null, undefined, 401);
  await api("orders", c, { ...body, total: -1 }, 400, {
    "Idempotency-Key": randomUUID(),
  });
  await api("orders", c, { ...body, total: 200 }, 409, {
    "Idempotency-Key": idem,
  });
  pass("JWT ownership, input validation, parallel idempotency");
  const status = (s, actor, expected = 200, order = o) =>
    api("orders/" + order.id + "/status", actor, { status: s }, expected);
  await status("ACCEPTED", r, 409);
  await status("READY", r, 409);
  const event = {
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
  };
  const pay = (
    secret = key,
    expected = 200,
    t = Math.floor(Date.now() / 1000),
  ) =>
    api("payments/webhook", null, event, expected, {
      "X-Signature":
        "t=" +
        t +
        ",v1=" +
        createHmac("sha256", secret)
          .update(t + "." + JSON.stringify(event))
          .digest("hex"),
    });
  await pay("wrong", 401);
  await pay(key, 401, Math.floor(Date.now() / 1000) - 600);
  await pay();
  await pay(key, 409);
  await status("ACCEPTED", c, 403);
  await status("ACCEPTED", r);
  pass("Payment gate, forged/stale/replayed webhooks, legal transitions");
  const ping = (actor, spot) =>
    api("riders/" + actor.id + "/location", actor, spot);
  const offers = (actor) => api("riders/" + actor.id + "/offers", actor);
  const waitOffer = async (actor, oid, ms = 20000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const q = (await offers(actor)).offers.find((f) => f.order_id === oid);
      if (q) return q;
      await sleep(500);
    }
    throw Error("offer timeout");
  };
  await ping(a, p);
  await ping(b, { lat: p.lat + 0.008, lng: p.lng });
  const readyTime = Date.now();
  await status("READY", r);
  const f = await waitOffer(a, o.id);
  assert(!(await offers(b)).offers.some((v) => v.order_id === o.id));
  pass("Nearest rider dispatch", Date.now() - readyTime + "ms observed");
  // Keep the second rider online while allowing the first offer to expire naturally.
  const g = await waitOffer(b, o.id, 42000);
  const accept = (actor, offer, expected = 200) =>
    api(
      "riders/" + actor.id + "/offers/" + offer.offer_id + "/accept",
      actor,
      {},
      expected,
    );
  await accept(a, f, 409);
  pass(
    "Real 30-second timeout and reassignment",
    Date.now() - readyTime + "ms observed",
  );
  const race = await Promise.allSettled(
    Array.from({ length: 8 }, () => accept(b, g)),
  );
  assert.equal(race.filter((v) => v.status === "fulfilled").length, 1);
  assert(
    race
      .filter((v) => v.status === "rejected")
      .every((v) => v.reason.message.includes("HTTP 409")),
  );
  pass("Parallel offer acceptance", "1 winner / 8 attempts");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 40000);
  try {
    const response = await fetch(base + "/api/" + path + "/track", {
      headers: { authorization: "Bearer " + c.token },
      signal: ctrl.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = "";
    const next = async (predicate) => {
      for (;;) {
        let cut;
        while ((cut = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = frame.split("\n").find((l) => l.startsWith("data: "));
          if (data) {
            const value = JSON.parse(data.slice(6));
            if (predicate(value)) return value;
          }
        }
        const { value, done } = await reader.read();
        assert(!done, "SSE ended");
        buffer += decoder.decode(value, { stream: true });
      }
    };
    const initial = await next((v) => v.rider_id === b.id);
    await ping(b, p);
    const updated = await next((v) => v.location && v.location.lat === p.lat);
    assert(initial.eta_seconds > updated.eta_seconds);
    await status("PICKED_UP", b);
    await next((v) => v.status === "PICKED_UP");
    pass(
      "Public SSE rider location, status and ETA",
      initial.eta_seconds + "s -> " + updated.eta_seconds + "s",
    );
    await reader.cancel();
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  for (const [question, tool] of [
    ["where is my order?", "getTracking"],
    ["why is it late?", "explainDelay"],
  ]) {
    const ans = await api("support/ask", c, { order_id: o.id, question });
    assert.equal(ans.status, "PICKED_UP");
    assert(ans.tools.includes(tool));
  }
  pass("Grounded support tool calls");
  await status("DELIVERED", b);
  assert.equal((await api(path, c)).status, "DELIVERED");
  if (persistenceFile)
    fs.writeFileSync(
      persistenceFile,
      JSON.stringify({ customer: c, id: o.id }),
      { mode: 0o600, flag: "wx" },
    );
  pass(
    "Delivered state" + (persistenceFile ? " and persistence probe saved" : ""),
  );
  const canceled = await api("orders", c, body, 200, {
    "Idempotency-Key": randomUUID(),
  });
  await status("CANCELLED", c, 200, canceled);
  pass("Legal cancellation");
  console.log("TOTAL", results.length);
}
async function verifyPersistence() {
  if (!persistenceFile)
    throw new Error(
      "Set PERSISTENCE_FILE to the private file created by the previous run.",
    );
  const { customer, id } = JSON.parse(fs.readFileSync(persistenceFile, "utf8"));
  const order = await api("orders/" + id, customer);
  assert.equal(order.status, "DELIVERED");
  console.log("PASS original JWT and delivered order after redeploy");
}
(process.argv.includes("--verify-persistence")
  ? verifyPersistence()
  : main()
).catch((e) => {
  console.error("FAIL", e.message);
  process.exitCode = 1;
});
