const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { once } = require("node:events");

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "tomato-recovery-"));
  const webhookSecret = randomBytes(32).toString("hex");
  const env = {
    ...process.env,
    JWT_SECRET: randomBytes(32).toString("hex"),
    WEBHOOK_SECRET: webhookSecret,
    EVAL_ENABLED: "true",
    DB: join(dir, "recovery.db"),
  };
  process.env.WEBHOOK_SECRET = webhookSecret;
  let child,
    port = 0;

  async function start() {
    child = spawn(
      process.execPath,
      [
        "-e",
        "const s=require('./server');s.once('listening',()=>process.send(s.address().port));",
      ],
      {
        cwd: __dirname,
        env: { ...env, PORT: String(port) },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const processReady = Promise.race([
      once(child, "message").then(([p]) => p),
      once(child, "exit").then(([code]) => {
        throw new Error("server exited: " + code);
      }),
    ]);
    let timer;
    try {
      port = await Promise.race([
        processReady,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("server did not start")),
            10000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }

  try {
    await start();
    process.env.BASE = "http://127.0.0.1:" + port;
    const {
      api,
      actors,
      create,
      pay,
      status,
      rider,
      near,
      sleep,
    } = require("./client");
    const {
      riders: [a, b],
      restaurants: [r],
      customers: [c],
    } = await actors(2);
    await rider(b, "location", { ...near, lat: near.lat + 0.005 });
    const order = await create(c, r, "recovery-order");
    await pay(order);
    await status(order, r, "ACCEPTED");
    await status(order, r, "READY");
    async function waitForOffer(actor, timeoutMs) {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const { offers } = await rider(actor, "offers");
        const matching = offers.find((f) => f.order_id === order.id);
        if (matching) return matching;
        await sleep(250);
      }
      throw new Error("offer not received by deadline");
    }
    const first = await waitForOffer(a, 3000);
    const expiredStart = performance.now();
    await stop();
    await start();
    const recovered = await waitForOffer(a, 3000);
    assert.equal(
      recovered.offer_id,
      first.offer_id,
      "pending offer must survive restart",
    );
    const snapshot = await api("orders/" + order.id, c);
    assert.equal(snapshot.status, "READY");
    assert.equal(snapshot.rider_id, null);
    await pay(order, 409);

    // Do not rewrite the database or shorten the real 30-second offer lifetime.
    const second = await waitForOffer(b, 35000);
    assert.notEqual(second.offer_id, first.offer_id);
    await rider(a, "offers/" + first.offer_id + "/accept", {}, 409);
    // Concurrent accepts after restart and actual expiry: exactly one
    // successful transaction, with every losing attempt returning 409.
    const race = await Promise.allSettled(
      Array.from({ length: 16 }, () =>
        rider(b, "offers/" + second.offer_id + "/accept", {}),
      ),
    );
    const winners = race.filter((v) => v.status === "fulfilled");
    assert.equal(winners.length, 1);
    for (const loser of race.filter((v) => v.status === "rejected"))
      assert.match(loser.reason.message, / 409 /);
    assert.equal(winners[0].value.rider_id, b.id);
    const reassignmentMs = Math.round(performance.now() - expiredStart);
    await status(order, b, "PICKED_UP");
    await status(order, b, "DELIVERED");
    await stop();
    await start();
    assert.equal((await api("orders/" + order.id, c)).status, "DELIVERED");
    // Read-only persisted-data verification after process replacement.
    const db = new (require("node:sqlite").DatabaseSync)(env.DB, {
      readOnly: true,
    });
    try {
      const durable = db
        .prepare("select status,rider_id from orders where id=?")
        .get(order.id);
      assert.equal(durable.status, "DELIVERED");
      assert.equal(durable.rider_id, b.id);
      assert.equal(
        db
          .prepare(
            "select count(*) n from offers where order_id=? and state='won'",
          )
          .get(order.id).n,
        1,
      );
      assert.equal(
        db.prepare("select count(*) n from jobs where order_id=?").get(order.id)
          .n,
        0,
      );
      assert.equal(
        db
          .prepare("select count(*) n from payments where order_id=?")
          .get(order.id).n,
        1,
      );
    } finally {
      db.close();
    }
    console.log(
      JSON.stringify({
        pass: "restart recovery + expiry + 16-way acceptance race",
        reassignment_ms_since_first_offer_observed: reassignmentMs,
        accepts: race.length,
        winners: winners.length,
        conflicts: race.length - winners.length,
        persisted_winning_offers: 1,
        persisted_payments: 1,
        remaining_jobs: 0,
      }),
    );
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
