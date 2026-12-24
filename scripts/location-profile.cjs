// Disposable, no-network-egress profile of the real location handler.
// Run: node scripts/location-profile.cjs [repo-directory]
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const root = resolve(process.argv[2] || resolve(__dirname, ".."));
const dir = mkdtempSync(join(tmpdir(), "tomato-location-profile-"));
Object.assign(process.env, {
  DB: join(dir, "test.db"),
  PORT: "0",
  JWT_SECRET: randomUUID(),
  WEBHOOK_SECRET: randomUUID(),
  EVAL_ENABLED: "true",
  GEMINI_FREE_TIER_CONFIRMED: "false",
});
const db = require(join(root, "db.js"));
const jwt = require(join(root, "node_modules/jsonwebtoken"));
const timings = {};
let recording = false;
for (const name of ["one", "all", "run", "tx", "actor", "order", "trips"]) {
  const fn = db[name];
  db[name] = (...args) => {
    const t = performance.now();
    try {
      return fn(...args);
    } finally {
      if (recording) {
        const key =
          name === "tx"
            ? "transaction"
            : /select \* from orders where rider_id/.test(args[0])
              ? "trips_read"
              : /select \* from orders where id=/.test(args[0])
                ? "order_read"
                : name;
        (timings[key] ||= []).push(performance.now() - t);
      }
    }
  };
}
const server = require(join(root, "server.js"));
const pct = (xs) =>
  +xs
    .slice()
    .sort((a, b) => a - b)
    [Math.ceil(xs.length * 0.95) - 1].toFixed(4);
async function main() {
  const riders = Array.from({ length: 100 }, (_, i) => "r" + i);
  db.tx(() => {
    db.run("insert into actors values('shop','restaurant',0,25.24,86.98,null)");
    db.run(
      "insert into actors values('customer','customer',0,25.25,86.98,null)",
    );
    for (const id of riders) {
      db.run(
        "insert into actors values(?,'rider',2,25.24,86.98,?)",
        id,
        Date.now(),
      );
      const a = db.actor(id);
      db.run(
        "insert into geo values(?,?,?,?,?)",
        a.rowid,
        a.lat,
        a.lat,
        a.lng,
        a.lng,
      );
      for (let i = 0; i < 2; i++)
        db.run(
          "insert into orders(id,customer_id,restaurant_id,status,paid,rider_id,lat,lng) values(?,'customer','shop','READY',1,?,25.25,86.98)",
          id + "o" + i,
          id,
        );
    }
  });
  const tasks = Array.from({ length: 1000 }, (_, i) => riders[i % 100]);
  const tokens = new Map(
    riders.map((id) => [
      id,
      jwt.sign({ sub: id, role: "rider" }, process.env.JWT_SECRET),
    ]),
  );
  const latencies = [];
  let cursor = 0;
  recording = true;
  await Promise.all(
    Array.from({ length: 40 }, async () => {
      while (cursor < tasks.length) {
        const i = cursor++,
          id = tasks[i],
          t = performance.now();
        const res = await fetch(
          "http://127.0.0.1:" +
            server.address().port +
            "/api/riders/" +
            id +
            "/location",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + tokens.get(id),
            },
            body: JSON.stringify({
              lat: 25.24 + (i % 90) * 0.00001,
              lng: 86.98,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal((await res.json()).ok, true);
        latencies.push(performance.now() - t);
      }
    }),
  );
  recording = false;
  console.log(
    JSON.stringify({
      requests: tasks.length,
      riders: riders.length,
      active_orders: 200,
      subscribers: 0,
      http_p95_ms: pct(latencies),
      db: Object.fromEntries(
        Object.entries(timings).map(([k, v]) => [
          k,
          {
            calls: v.length,
            p95_ms: pct(v),
            sum_ms: +v.reduce((a, b) => a + b, 0).toFixed(2),
          },
        ]),
      ),
    }),
  );
}
server.once("listening", () =>
  main()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => {
      server.close(() => rmSync(dir, { recursive: true, force: true }));
      server.closeAllConnections();
    }),
);
