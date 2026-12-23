const assert = require("node:assert/strict");
const { createLimiter } = require("./limiter");
let now = 0;
const l = createLimiter({ clock: () => now, max: 3 });
const take = (id = "a", path = "/support/ask") => l.take(path, id);
now = 59999;
for (let i = 0; i < 12; i++) assert.equal(take(), 0);
assert.equal(take(), 1);
now = 60000;
assert.equal(take(), 1);
now = 60999;
assert.equal(take(), 0);
assert.equal(take("b"), 0);
assert.equal(take("a", "/orders"), 0);
for (let i = 0; i < 100000; i++) assert(take("new" + i) > 0);
assert.equal(l.size(), 3);
assert.equal(take(), 1);
now += 120000;
l.sweep();
assert.equal(l.size(), 0);
for (let i = 0; i < 30; i++) assert.equal(take("ip", "/eval/actors"), 0);
assert.equal(take("ip", "/eval/actors"), 2);
now += 2000;
assert.equal(take("ip", "/eval/actors"), 0);
Object.assign(process.env, {
  DB: ":memory:",
  PORT: "0",
  JWT_SECRET: crypto.randomUUID(),
  WEBHOOK_SECRET: "test",
  EVAL_ENABLED: "true",
  TOKEN_BUCKETS: "true",
  GEMINI_FREE_TIER_CONFIRMED: "false",
});
const server = require("./server");
server.once("listening", async () => {
  try {
    process.env.BASE = "http://127.0.0.1:" + server.address().port;
    const { actors, create, api } = require("./client");
    const {
      customers: [a, b],
      restaurants: [shop],
    } = await actors(0, 2);
    const o = await create(a, shop);
    const ask = (actor) =>
      fetch(process.env.BASE + "/api/support/ask", {
        method: "POST",
        headers: {
          authorization: "Bearer " + actor.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          order_id: o.id,
          question: "where is my order?",
        }),
      });
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => ask(a)),
    );
    assert.equal(responses.filter((r) => r.status === 200).length, 12);
    for (const r of responses.filter((r) => r.status !== 200)) {
      assert.equal(r.status, 429);
      assert.equal(r.headers.get("retry-after"), "1");
      assert.deepEqual(await r.json(), { error: { code: "rate_limited" } });
    }
    assert.equal((await ask(b)).status, 403);
    assert.equal((await api("orders/" + o.id, a)).id, o.id);
    console.log(
      "PASS refill, boundary, memory cap, sweep, actor and route isolation, 20 simultaneous requests, 429 headers",
    );
  } finally {
    server.close();
  }
});
