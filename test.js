Object.assign(process.env, {
  DB: ":memory:",
  GEMINI_FREE_TIER_CONFIRMED: "false",
  PORT: "0",
  JWT_SECRET: crypto.randomUUID(),
  WEBHOOK_SECRET: "isolated-test",
  EVAL_ENABLED: "true",
});
const server = require("./server"),
  assert = require("node:assert/strict");
server.once("listening", async () => {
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
    sleep,
  } = require("./client");
  const { one, run, trips } = require("./db"),
    { tick } = require("./dispatch");
  try {
    const {
      riders: [a, b],
      restaurants: [r],
      customers: [c, x],
    } = await actors(2, 2);
    await rider(b, "location", { ...near, lat: 25.245 });
    const orders = await Promise.all(
      Array.from({ length: 15 }, () => create(c, r, "retry")),
    );
    const o = orders[0];
    assert(orders.every((v) => v.id === o.id));
    const path = "orders/" + o.id;
    await api(path, x, undefined, {}, 403);
    await api(path, null, undefined, {}, 401);
    await status(o, r, "ACCEPTED", 409);
    await pay(o, 401, "wrong");
    await pay(o, 401, undefined, 1234567890);
    await pay(o);
    await pay(o, 409);
    await status(o, c, "ACCEPTED", 403);
    await status(o, r, "ACCEPTED");
    await status(o, r, "READY");
    tick();
    const offer = async (a) => (await rider(a, "offers")).offers[0];
    const f = await offer(a);
    assert(f);
    const accept = (f) => "offers/" + f.offer_id + "/accept";
    run("update offers set expires=?", Date.now() - 1);
    await rider(a, accept(f), {}, 409);
    run("update jobs set due=0");
    tick();
    const g = await offer(b);
    assert(g);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => rider(b, accept(g), {})),
    );
    assert.equal(results.filter((v) => v.status === "fulfilled").length, 1);
    assert(
      results
        .filter((v) => v.status === "rejected")
        .every((v) => v.reason.message.includes("409")),
    );
    const stream = await fetch(base + "/api/" + path + "/track", {
      headers: { authorization: "Bearer " + c.token },
      signal: AbortSignal.timeout(5000),
    });
    const reader = stream.body.getReader();
    const event = async () =>
      JSON.parse(
        Buffer.from((await reader.read()).value)
          .toString()
          .split("data: ")[1],
      );
    const first = await event();
    await rider(b, "location", near);
    const second = await event();
    assert(first.eta_seconds > second.eta_seconds);
    assert(!second.request);
    await status(o, b, "PICKED_UP");
    assert.equal((await event()).status, "PICKED_UP");
    await reader.cancel();
    for (const question of ["where is my order?", "why is it late?"]) {
      const ans = await api("support/ask", c, { order_id: o.id, question });
      assert.equal(ans.status, "PICKED_UP");
      assert.equal(
        ans.tools[1],
        question.startsWith("why") ? "explainDelay" : "getTracking",
      );
    }
    await status(o, b, "DELIVERED");
    assert.equal(trips(b.id).length, 0);
    const cancelled = await create(c, r);
    await status(cancelled, c, "CANCELLED");
    await pay(cancelled, 409);
    run("update actors set seen=0 where role='rider'");
    const pending = await create(c, r);
    await pay(pending);
    await status(pending, r, "ACCEPTED");
    await status(pending, r, "READY");
    tick();
    assert.equal(
      one("select count(*) n from offers where state='pending'").n,
      0,
    );
    const admin = {
      token: require("jsonwebtoken").sign(
        { role: "admin", sub: "ops" },
        process.env.JWT_SECRET,
      ),
    };
    assert.equal((await api("ops/delays", admin))[0].reason, "awaiting_rider");
    await api("ops/delays", c, undefined, {}, 403);
    // Two support queries already consumed tokens.
    const remaining = process.env.TOKEN_BUCKETS === "false" ? 58 : 10;
    for (let i = 0; i <= remaining; i++)
      await api(
        "support/ask",
        c,
        { order_id: o.id, question: "where is my order?" },
        {},
        i === remaining ? 429 : 200,
      );
    assert.equal((await fetch(base + "/docs/")).status, 200);
    console.log(
      "PASS HTTP lifecycle, replay, roles, nearest, timeout, parallel accept, SSE, ETA, support, cancellation, offline, docs",
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
