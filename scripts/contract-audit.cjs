// Isolated black-box contract checks. No external service or credentials.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
Object.assign(process.env, {
  PORT: "0",
  DB: ":memory:",
  JWT_SECRET: randomUUID(),
  WEBHOOK_SECRET: randomUUID(),
  GEMINI_FREE_TIER_CONFIRMED: "false",
  EVAL_ENABLED: "true",
});
const server = require("../server");

async function audit() {
  process.env.BASE = "http://127.0.0.1:" + server.address().port;
  const {
    base,
    actors,
    api,
    create,
    pay,
    rider,
    status,
    sleep,
  } = require("../client");
  const spec = await (await fetch(base + "/openapi.json")).json();
  for (const [method, paths] of Object.entries({
    post: [
      "eval/actors",
      "orders",
      "orders/{id}/status",
      "payments/webhook",
      "riders/{id}/location",
      "riders/{id}/offers/{offerId}/accept",
      "support/ask",
    ],
    get: ["orders/{id}", "orders/{id}/track", "riders/{id}/offers"],
  })) {
    for (const path of paths)
      assert(spec.paths["/api/" + path]?.[method], path);
  }
  const {
    riders: [a, b],
    customers: [c, x],
    restaurants: [r],
  } = await actors(2, 2);
  assert.equal(a.capacity, 2);
  const body = { restaurant_id: r.id, total: 100 };
  await api("orders", c, body, {}, 400);
  const o = await create(c, r, "same");
  assert.equal(o.total, 100);
  assert.equal(o.status, "PLACED");
  await api(
    "orders",
    c,
    { ...body, total: 101 },
    { "Idempotency-Key": "same" },
    409,
  );
  const other = await create(x, r, "same");
  assert.notEqual(o.id, other.id);
  await status(other, x, "CANCELLED");
  const path = "orders/" + o.id;
  await api(path + "/track", x, undefined, {}, 403);
  await api("riders/" + a.id + "/offers", b, undefined, {}, 403);
  await rider(a, "location", { lat: 91, lng: 0 }, 400);
  await pay({ ...o, total: 101 }, 409);
  assert.equal((await api(path, c)).paid, 0);
  await pay(o);
  await status(o, r, "ACCEPTED");
  await status(o, r, "READY");
  await status(o, c, "CANCELLED", 409);
  let winner;
  for (let i = 0; i < 40 && !winner; i++) {
    for (const who of [a, b]) {
      const { offers } = await rider(who, "offers");
      if (offers.length) {
        assert.equal(offers[0].order_id, o.id);
        assert(offers[0].offer_id);
        assert(!winner);
        winner = { who, action: "offers/" + offers[0].offer_id + "/accept" };
      }
    }
    if (!winner) await sleep(50);
  }
  assert(winner);
  const { who, action } = winner,
    peer = who === a ? b : a;
  await rider(peer, action, {}, 404);
  await rider(who, action, {});
  await status(o, peer, "PICKED_UP", 403);
  async function reconnect(expected) {
    const res = await fetch(base + "/api/" + path + "/track", {
      headers: { Authorization: "Bearer " + c.token },
      signal: AbortSignal.timeout(3000),
    });
    assert.match(res.headers.get("content-type"), /^text\/event-stream/);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let frame = "";
    try {
      while (!frame.includes("\n\n")) {
        const { done, value } = await reader.read();
        assert(!done);
        frame += value;
      }
      const event = JSON.parse(
        frame
          .split("\n")
          .find((s) => s.startsWith("data: "))
          .slice(6),
      );
      assert.equal(event.id, o.id);
      assert.equal(event.status, expected);
    } finally {
      await reader.cancel();
    }
  }
  await reconnect("READY");
  await status(o, who, "PICKED_UP");
  await reconnect("PICKED_UP");
  await status(o, who, "DELIVERED");
  await status(o, who, "DELIVERED", 409);
  console.log(
    "PASS contract paths, actor isolation, idempotency scope, amount, offer ownership, SSE reconnect, terminal state",
  );
}
server.once("listening", () =>
  audit()
    .catch((err) => {
      console.error(err.name, err.code || "audit failure");
      process.exitCode = 1;
    })
    .finally(() => {
      server.close();
      server.closeAllConnections();
    }),
);
