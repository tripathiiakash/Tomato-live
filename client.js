const { createHmac } = require("node:crypto");
const base = process.env.BASE || "http://localhost:3000";
const latencies = [];
async function api(path, a, b, h = {}, expected = 200) {
  const t = performance.now();
  const r = await fetch(base + "/api/" + path, {
    method: b ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(a ? { authorization: "Bearer " + a.token } : {}),
      ...h,
    },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(15000),
  });
  const result = await r.json();
  if (r.status !== expected)
    throw Error(path + " " + r.status + " " + JSON.stringify(result));
  latencies.push(performance.now() - t);
  return result;
}
const near = { lat: 25.24, lng: 86.98 };
const actors = (riders, customers = 1) =>
  api("eval/actors", null, {
    riders,
    customers,
    restaurants: 1,
    near,
    rider_capacity: 2,
  });
const create = (c, r, key = crypto.randomUUID()) =>
  api(
    "orders",
    c,
    {
      restaurant_id: r.id,
      total: 100,
      delivery_location: { lat: 25.25, lng: 86.98 },
    },
    { "Idempotency-Key": key },
  );
function pay(
  o,
  expected = 200,
  secret = process.env.WEBHOOK_SECRET,
  t = Math.floor(Date.now() / 1000),
) {
  const b = {
    id: o.id,
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
  };
  const sig = createHmac("sha256", secret)
    .update(t + "." + JSON.stringify(b))
    .digest("hex");
  return api(
    "payments/webhook",
    null,
    b,
    { "X-Signature": "t=" + t + ",v1=" + sig },
    expected,
  );
}
const status = (o, a, status, expected) =>
  api("orders/" + o.id + "/status", a, { status }, {}, expected);
const rider = (a, path, b, expected) =>
  api("riders/" + a.id + "/" + path, a, b, {}, expected);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = {
  api,
  actors,
  create,
  pay,
  status,
  rider,
  sleep,
  near,
  latencies,
  base,
};
