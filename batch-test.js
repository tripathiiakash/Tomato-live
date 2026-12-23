const assert = require("node:assert/strict");
Object.assign(process.env, {
  DB: ":memory:",
  BATCH_ETA: "true",
  ROUTE_BATCHING: "true",
  PORT: "0",
  JWT_SECRET: crypto.randomUUID(),
  WEBHOOK_SECRET: "fixture",
  EVAL_ENABLED: "true",
});
const { plan, routeFor } = require("./batching");
const { run, one, trips, all } = require("./db");
const { queue, tick, accept } = require("./dispatch");
const origin = { lat: 0, lng: 0 };
function job(id, lat) {
  return { id, restaurant_id: "shop", status: "READY", lat, lng: 0 };
}
const x = job("x", 0.01),
  y = job("y", 0.012),
  z = job("z", -0.01);
const pair = plan(origin, [x, y], () => origin);
assert.deepEqual(
  pair.stops.map((s) => s.kind),
  ["pickup", "pickup", "delivery", "delivery"],
);
assert.equal(pair.stops[2].order_id, "x");
assert(Math.abs(pair.incremental_m - 222) < 2);
assert.equal(
  plan(origin, [x, z], () => origin),
  null,
);
for (const orders of [
  [x, job("long", 0.04)],
  [job("long", 0.04), x],
])
  assert.equal(
    plan(origin, orders, () => origin),
    null,
  );
assert.equal(
  plan(origin, [{ ...x, status: "PICKED_UP" }, y], () => origin).stops.length,
  3,
);
const server = require("./server");
server.once("listening", async () => {
  try {
    process.env.BASE = "http://127.0.0.1:" + server.address().port;
    const { api, actors, pay, status, rider, near } = require("./client");
    const {
      customers: [c],
      restaurants: [shop],
      riders: [a, b],
    } = await actors(2);
    await rider(b, "location", { ...near, lng: near.lng + 0.003 });
    async function ready(delta) {
      const o = await api(
        "orders",
        c,
        {
          restaurant_id: shop.id,
          total: 100,
          delivery_location: { ...near, lat: near.lat + delta },
        },
        { "Idempotency-Key": crypto.randomUUID() },
      );
      await pay(o);
      await status(o, shop, "ACCEPTED");
      await status(o, shop, "READY");
      tick();
      return o;
    }
    const pending = (o) =>
      one("select * from offers where order_id=? and state='pending'", o.id);
    const first = await ready(0.01),
      opposite = await ready(-0.01);
    assert.equal(pending(first).rider_id, a.id);
    assert.equal(pending(opposite).rider_id, b.id);
    const second = await ready(0.012);
    const f = pending(first),
      g = pending(second);
    assert.equal(g.rider_id, a.id);
    const admin = {
      token: require("jsonwebtoken").sign(
        { sub: "admin", role: "admin" },
        process.env.JWT_SECRET,
      ),
    };
    await status(opposite, admin, "CANCELLED");
    assert.equal(pending(opposite), undefined);
    run("update actors set seen=0 where id=?", a.id);
    assert.throws(() => accept(g.offer_id, a.id), /unavailable/);
    await rider(a, "location", near);
    const race = await Promise.allSettled(
      Array.from({ length: 16 }, (_, i) =>
        rider(a, "offers/" + (i % 2 ? f : g).offer_id + "/accept", {}),
      ),
    );
    assert.equal(race.filter((r) => r.status === "fulfilled").length, 2);
    assert(
      race
        .filter((r) => r.status === "rejected")
        .every((r) => r.reason.message.includes("409")),
    );
    assert.equal(trips(a.id).length, 2);
    assert.equal(all("select * from offers where state='won'").length, 2);
    const route = (await rider(a, "route")).route;
    assert.equal(route.stops.length, 4);
    assert.equal(route.stops[2].order_id, first.id);
    await api("riders/" + a.id + "/route", b, undefined, {}, 403);
    const readSecond = () => api("orders/" + second.id, c);
    const paired = await readSecond();
    assert.equal(paired.eta_seconds, 373);
    assert(!JSON.stringify(paired).includes(first.id));
    process.env.BATCH_ETA = "false";
    assert.equal((await readSecond()).eta_seconds, 283);
    process.env.BATCH_ETA = "true";
    const events = [];
    const stream = new (require("node:events").EventEmitter)();
    stream.writeHead = () => {};
    stream.write = (line) => {
      events.push(JSON.parse(line.split("data: ")[1]));
      return true;
    };
    require("./tracking").subscribe(paired, stream);
    const third = await ready(0.011);
    assert.equal(pending(third).rider_id, b.id);
    const expired = pending(third);
    run("update offers set expires=0 where offer_id=?", expired.offer_id);
    assert.throws(() => accept(expired.offer_id, b.id), /offer_unavailable/);
    await status(first, admin, "CANCELLED");
    assert.equal(routeFor(a.id), null);
    assert.equal(events.at(-1).eta_seconds, 283);
    assert(!JSON.stringify(events).includes(first.id));
    queue(third.id, 0);
    tick();
    assert.equal(pending(third).rider_id, a.id);
    accept(pending(third).offer_id, a.id);
    assert.equal(routeFor(a.id).stops.length, 4);
    for (const o of [second, third]) await status(o, a, "PICKED_UP");
    assert.equal(routeFor(a.id).stops.length, 2);
    assert.equal(events.at(-1).eta_seconds, 253);
    await rider(a, "location", { ...near, lat: near.lat + 0.005 });
    assert(events.at(-1).eta_seconds < 253);
    assert(!JSON.stringify(events).includes(third.id));
    stream.emit("close");
    for (const o of [third, second]) await status(o, a, "DELIVERED");
    assert.equal(routeFor(a.id), null);
    assert.equal(one("select count(*) n from jobs").n, 0);
    console.log(
      "PASS route bounds, precedence, pending compatibility, offline/reconnect, 16 accepts / 2 wins, ownership, expiry, cancellation, requeue and delivery",
    );
  } finally {
    server.close();
  }
});
