const {
  actors,
  create,
  pay,
  status,
  rider,
  sleep,
  near,
  latencies,
  api,
} = require("./client");
const assert = require("node:assert/strict");
async function parallel(items, fn) {
  let i = 0;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}
async function main() {
  const start = Date.now(),
    n = Number(process.argv[2] || 200);
  const {
    riders,
    customers,
    restaurants: [r],
  } = await actors(100, n);
  const orders = new Set(),
    assigned = new Set();
  let last = 0,
    peak = 0;
  async function move() {
    last = Date.now();
    await parallel(riders, (a) =>
      rider(a, "location", { ...near, lat: near.lat + Math.random() * 0.005 }),
    );
  }
  await move();
  await parallel(customers, async (c) => {
    const o = await create(c, r);
    orders.add(o.id);
    await pay(o);
    await status(o, r, "ACCEPTED");
    await status(o, r, "READY");
  });
  let batch = [];
  while (assigned.size < n) {
    if (Date.now() - start > 120000) throw Error("timeout " + assigned.size);
    if (Date.now() - last >= 5000) await move();
    await parallel(riders, async (a) => {
      const { offers } = await rider(a, "offers");
      await Promise.all(
        offers.map(async (f) => {
          assert(orders.has(f.order_id), "use a dedicated empty database");
          const o = await rider(a, "offers/" + f.offer_id + "/accept", {});
          assert.equal(o.rider_id, a.id);
          assert(!assigned.has(o.id));
          assigned.add(o.id);
          batch.push({ o, a });
          a.busy = (a.busy || 0) + 1;
          peak = Math.max(peak, a.busy);
          assert(a.busy <= a.capacity);
        }),
      );
    });
    if (batch.length === 200 || assigned.size === n) {
      console.log("active", batch.length, "waiting", n - assigned.size);
      await move();
      await parallel(batch, async ({ o, a }) => {
        await status(o, a, "PICKED_UP");
        await status(o, a, "DELIVERED");
        a.busy--;
      });
      batch = [];
    }
    await sleep(180);
  }
  latencies.sort((a, b) => a - b);
  console.log({
    delivered: assigned.size,
    peak,
    elapsed_ms: Date.now() - start,
    requests: latencies.length,
    p95_ms: Math.round(latencies[Math.floor(latencies.length * 0.95)]),
  });
}
main();
