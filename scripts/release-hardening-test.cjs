// Extra release checks using an in-memory database and real HTTP/SSE requests.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
Object.assign(process.env, {
  PORT: "0",
  DB: ":memory:",
  JWT_SECRET: randomUUID(),
  WEBHOOK_SECRET: randomUUID(),
  EVAL_ENABLED: "true",
  GEMINI_FREE_TIER_CONFIRMED: "false",
});
const server = require("../server");
const { run, one, actor } = require("../db");
const { tick } = require("../dispatch");
async function main() {
  process.env.BASE = "http://127.0.0.1:" + server.address().port;
  const {
    api,
    actors,
    create,
    pay,
    status,
    rider,
    near,
    base,
  } = require("../client");
  const {
    riders: [a, b],
    customers: [c, d],
    restaurants: [r],
  } = await actors(2, 2);
  const admin = {
    token: require("jsonwebtoken").sign(
      { sub: "ops", role: "admin" },
      process.env.JWT_SECRET,
    ),
  };
  run("update actors set seen=0 where id=?", b.id);
  const [first, second] = await Promise.all([create(c, r), create(d, r)]);
  const ready = async (o) => {
    await pay(o);
    await status(o, r, "ACCEPTED");
    await status(o, r, "READY");
  };
  await ready(first);
  await ready(second);
  tick();
  // Use a single rider to form a compatible pair. The other rider starts offline.
  const winner = (await rider(a, "offers")).offers;
  const other = (await rider(b, "offers")).offers;
  assert.equal(winner.length, 2);
  assert.equal(other.length, 0);
  const owners = new Map();
  for (const [who, offers] of [
    [a, winner],
    [b, other],
  ])
    for (const f of offers) {
      let o;
      if (!owners.size) {
        const response = await fetch(
          base + "/api/riders/" + who.id + "/offers/" + f.offer_id + "/accept",
          {
            method: "POST",
            headers: { authorization: "Bearer " + who.token },
          },
        );
        assert.equal(response.status, 200);
        o = await response.json();
      } else o = await rider(who, "offers/" + f.offer_id + "/accept", {});
      owners.set(o.id, who);
    }
  const firstRider = owners.get(first.id),
    secondRider = owners.get(second.id);
  assert(firstRider && secondRider);
  const stale = () => api("ops/stale-assignments", admin);
  await api("ops/stale-assignments", c, undefined, {}, 403);
  await api("ops/stale-assignments", null, undefined, {}, 401);
  assert.deepEqual(await stale(), []);
  // A second rider is available now, but custody must not change.
  await rider(b, "location", near);
  // An accepted order and a picked-up order both require operational attention.
  await status(second, secondRider, "PICKED_UP");
  const oldSeen = Date.now() - 61000;
  run(
    "update actors set seen=? where id=? or id=?",
    oldSeen,
    firstRider.id,
    secondRider.id,
  );
  tick();
  const alerts = await stale();
  assert.equal(alerts.length, 2);
  for (const [o, expected, who] of [
    [first, "READY", firstRider],
    [second, "PICKED_UP", secondRider],
  ]) {
    const alert = alerts.find((x) => x.id === o.id);
    assert.equal(alert.status, expected);
    assert.equal(alert.rider_id, who.id);
    assert.equal(alert.last_seen_at, oldSeen);
    assert(alert.age_seconds >= 60);
    assert.equal(alert.reason, "location_stale");
    assert(!("lat" in alert));
    assert(!("customer_id" in alert));
    assert.equal(
      one("select rider_id from orders where id=?", o.id).rider_id,
      who.id,
    );
    assert.equal(
      one(
        "select count(*) n from offers where order_id=? and state='won'",
        o.id,
      ).n,
      1,
    );
    assert.equal(
      one("select count(*) n from jobs where order_id=?", o.id).n,
      0,
    );
  }
  assert.equal((await api("orders/" + first.id, c)).eta_seconds, null);
  // Two real SSE streams, no co-customer coordinates or IDs in frames.
  async function connect(o, customer) {
    const response = await fetch(base + "/api/orders/" + o.id + "/track", {
      headers: { authorization: "Bearer " + customer.token },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buf = "";
    return {
      read: async () => {
        while (!buf.includes("\n\n")) {
          const { done, value } = await reader.read();
          assert(!done);
          buf += value;
        }
        const end = buf.indexOf("\n\n"),
          frame = buf.slice(0, end);
        buf = buf.slice(end + 2);
        return JSON.parse(
          frame
            .split("\n")
            .find((line) => line.startsWith("data: "))
            .slice(6),
        );
      },
      close: () => reader.cancel(),
    };
  }
  const x = await connect(first, c),
    y = await connect(second, d);
  try {
    assert.equal((await x.read()).location, null);
    assert.equal((await y.read()).location, null);
    // If both orders share a rider, the single ping must refresh both streams.
    await rider(firstRider, "location", {
      lat: near.lat + 0.001,
      lng: near.lng,
    });
    if (secondRider.id !== firstRider.id)
      await rider(secondRider, "location", {
        lat: near.lat + 0.001,
        lng: near.lng,
      });
    for (const [stream, o, peer] of [
      [x, first, second],
      [y, second, first],
    ]) {
      const frame = await stream.read();
      assert.equal(frame.id, o.id);
      assert.equal(frame.location.lat, near.lat + 0.001);
      assert.equal(typeof frame.eta_seconds, "number");
      assert(!JSON.stringify(frame).includes(peer.id));
    }
    assert.deepEqual(await stale(), []);
  } finally {
    await x.close();
    await y.close();
  }
  // Verify after streams close the ping still updates actors and spatial index.
  await rider(firstRider, "location", { lat: near.lat + 0.002, lng: near.lng });
  const aRow = actor(firstRider.id);
  const geo = one("select s,n,w,e from geo where key=?", aRow.rowid);
  assert.equal(aRow.lat, near.lat + 0.002);
  assert(geo.s <= aRow.lat && geo.n >= aRow.lat);
  assert(geo.w <= aRow.lng && geo.e >= aRow.lng);
  await status(first, firstRider, "PICKED_UP");
  await status(first, firstRider, "DELIVERED");
  await status(second, secondRider, "DELIVERED");
  assert.deepEqual(await stale(), []);
  const spec = await (await fetch(base + "/openapi.json")).json();
  for (const methods of Object.values(spec.paths))
    for (const op of Object.values(methods)) assert(op.responses[200].content);
  assert(
    spec.paths["/api/orders/{id}/track"].get.responses[200].content[
      "text/event-stream"
    ],
  );
  assert.equal(
    spec.paths["/api/riders/{id}/offers/{offerId}/accept"].post.requestBody
      .required,
    false,
  );
  console.log(
    "PASS stale READY/PICKED_UP alerts, admin ownership, unchanged assigned rider/jobs/winner, dual SSE refresh and recovery, R-tree write and OpenAPI responses",
  );
}
server.once("listening", () =>
  main()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => {
      server.close();
      server.closeAllConnections();
    }),
);
