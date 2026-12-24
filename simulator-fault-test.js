// Exercise the actual client with a real API and a local fault-injection proxy.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { once } = require("node:events");
const http = require("node:http");

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "tomato-simulator-faults-"));
  const db = join(dir, "fault.db");
  const env = {
    ...process.env,
    PORT: "0",
    DB: db,
    EVAL_ENABLED: "true",
    JWT_SECRET: randomBytes(32).toString("hex"),
    WEBHOOK_SECRET: randomBytes(32).toString("hex"),
  };
  const child = spawn(
    process.execPath,
    [
      "-e",
      "const s=require('./server');s.once('listening',()=>process.send(s.address().port));",
    ],
    { cwd: __dirname, env, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  let proxy, simulator;
  const injected = new Set();
  const error = (res, status, code) => {
    res.writeHead(status, {
      "content-type": "application/json",
      ...(status === 429 ? { "retry-after": "1" } : {}),
    });
    res.end(JSON.stringify({ error: { code } }));
  };
  try {
    const [port] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(() => {
        throw Error("API exited");
      }),
    ]);
    const origin = "http://127.0.0.1:" + port;
    proxy = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks),
          route = req.url;
        if (
          req.method === "GET" &&
          route.endsWith("/offers") &&
          !injected.has("rate-limit")
        ) {
          injected.add("rate-limit");
          return error(res, 429, "injected_throttle");
        }
        const accepting = /^\/api\/riders\/[^/]+\/offers\/[^/]+\/accept$/.test(
          route,
        );
        if (accepting && !injected.has("stale-inbox")) {
          injected.add("stale-inbox");
          return error(res, 409, "offer_unavailable");
        }
        const actual = await fetch(origin + route, {
          method: req.method,
          headers: {
            "content-type": "application/json",
            ...(req.headers.authorization
              ? { authorization: req.headers.authorization }
              : {}),
            ...(req.headers["idempotency-key"]
              ? { "idempotency-key": req.headers["idempotency-key"] }
              : {}),
            ...(req.headers["x-signature"]
              ? { "x-signature": req.headers["x-signature"] }
              : {}),
          },
          body: req.method === "POST" ? body : undefined,
        });
        const bytes = Buffer.from(await actual.arrayBuffer());
        let key;
        if (req.method === "POST") {
          if (route === "/api/orders") key = "create";
          else if (route === "/api/payments/webhook") key = "payment";
          else if (accepting) key = "accept";
          else if (route.endsWith("/status")) {
            const status = JSON.parse(body).status;
            if (["READY", "DELIVERED"].includes(status)) key = status;
          }
        }
        // The API has committed successfully, but the client receives a 503.
        if (key && actual.ok && !injected.has(key)) {
          injected.add(key);
          return error(res, 503, "injected_lost_response");
        }
        res.writeHead(actual.status, { "content-type": "application/json" });
        res.end(bytes);
      } catch {
        error(res, 502, "proxy_error");
      }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    simulator = spawn(process.execPath, ["simulate.js", "18"], {
      cwd: __dirname,
      env: {
        ...env,
        BASE: "http://127.0.0.1:" + proxy.address().port,
        SIM_RIDERS: "6",
        SIM_PRODUCERS: "6",
        SIM_RAMP_MS: "6000",
        SIM_WINDOW_MS: "20000",
        SIM_DRAIN_MS: "10000",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    simulator.stdout.on("data", (c) => (output += c));
    const [code] = await once(simulator, "exit");
    assert.equal(code, 0, output);
    const report = JSON.parse(output.trim().split("\n").at(-1));
    assert.equal(injected.size, 7);
    assert.equal(report.delivered, 18);
    assert.equal(
      report.heartbeat_slots,
      report.heartbeat_success +
        report.heartbeat_failed +
        report.heartbeat_skipped,
    );
    assert.equal(report.http_timings.all.samples, report.requests);
    assert.ok(report.http_timings.all.fetch_samples <= report.requests);
    assert.ok(report.http_timings.all.client_queue_p95_ms >= 0);
    assert.equal(
      report.heartbeat_mode,
      process.env.SIM_HEARTBEAT_MODE || "wave",
    );
    assert.equal(report.duplicate_assignments, 0);
    assert.equal(report.capacity_violations, 0);
    assert.equal(report.response_codes["503"], 5);
    assert.equal(report.response_codes["429"], 1);
    assert.equal(report.offer_conflicts, 1);
    assert.ok(report.reconciled_accepts >= 1);
    assert.ok(report.transient_retries >= 1);
    const audit = spawn(process.execPath, ["audit-sim.js", db, "18"], {
      cwd: __dirname,
      stdio: "inherit",
    });
    assert.equal((await once(audit, "exit"))[0], 0);
    console.log(
      JSON.stringify({
        pass: "simulator lost-response and stale-inbox recovery",
        delivered: report.delivered,
        reconciled_accepts: report.reconciled_accepts,
        transient_retries: report.transient_retries,
        offer_conflicts: report.offer_conflicts,
        injected_failures: injected.size,
      }),
    );
  } finally {
    if (simulator && simulator.exitCode === null) simulator.kill();
    if (proxy) {
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
    }
    if (child.exitCode === null) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
