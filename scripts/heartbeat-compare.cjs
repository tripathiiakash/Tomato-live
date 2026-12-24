// Local experiment with fixed artificial request delays, not a WAN benchmark.
// Wave and staggered modes use identical inputs, limits and fresh DBs.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const http = require("node:http");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { randomUUID } = require("node:crypto");
const cwd = resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function run(mode) {
  const dir = await mkdtemp(join(tmpdir(), "tomato-heartbeat-"));
  const db = join(dir, "test.db");
  const env = {
    ...process.env,
    DB: db,
    PORT: "0",
    EVAL_ENABLED: "true",
    JWT_SECRET: randomUUID(),
    WEBHOOK_SECRET: randomUUID(),
    GEMINI_FREE_TIER_CONFIRMED: "false",
  };
  delete env.SIM_MANIFEST;
  delete env.GEMINI_API_KEY;
  const api = spawn(
    process.execPath,
    [
      "-e",
      "const s=require('./server');s.once('listening',()=>process.send(s.address().port));",
    ],
    { cwd, env, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  let proxy, sim;
  try {
    const [port] = await Promise.race([
      once(api, "message"),
      once(api, "exit").then(() => {
        throw Error("server exited");
      }),
    ]);
    proxy = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        // Fixed added wait before forwarding; includes no actual network distance.
        await sleep(req.url.endsWith("/location") ? 1400 : 100);
        if (res.destroyed) return;
        const headers = {};
        for (const key of [
          "content-type",
          "authorization",
          "idempotency-key",
          "x-signature",
        ])
          if (req.headers[key]) headers[key] = req.headers[key];
        const result = await fetch("http://127.0.0.1:" + port + req.url, {
          method: req.method,
          headers,
          body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
        });
        const bytes = Buffer.from(await result.arrayBuffer());
        res.writeHead(result.status, {
          "content-type": "application/json",
          ...(result.headers.has("retry-after")
            ? { "retry-after": result.headers.get("retry-after") }
            : {}),
        });
        res.end(bytes);
      } catch {
        if (!res.destroyed) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end('{"error":{"code":"proxy_error"}}');
        }
      }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    sim = spawn(process.execPath, ["simulate.js", "300"], {
      cwd,
      env: {
        ...env,
        BASE: "http://127.0.0.1:" + proxy.address().port,
        SIM_RIDERS: "100",
        SIM_PRODUCERS: "24",
        SIM_HTTP_CONCURRENCY: "40",
        SIM_RAMP_MS: "30000",
        SIM_POLL_MS: "1800",
        SIM_WINDOW_MS: "120000",
        SIM_DRAIN_MS: "30000",
        SIM_HTTP_TIMEOUT_MS: "15000",
        SIM_HEARTBEAT_MODE: mode,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    sim.stdout.on("data", (ch) => {
      stdout += ch;
    });
    const [code] = await once(sim, "close");
    const report = JSON.parse(stdout.trim().split("\n").at(-1));
    console.log(
      JSON.stringify({
        mode,
        artificial_ms: { location: 1400, other: 100 },
        report,
      }),
    );
    assert.equal(code, 0);
    assert.equal(
      report.heartbeat_slots,
      report.heartbeat_success +
        report.heartbeat_failed +
        report.heartbeat_skipped,
    );
    assert.equal(report.http_timings.all.samples, report.requests);
    assert.equal(report.observed_http_concurrency, 40);
    assert.equal(report.heartbeat_riders_with_success, 100);
    const audit = spawn(process.execPath, ["audit-sim.js", db, "300"], {
      cwd,
      stdio: "inherit",
    });
    assert.equal((await once(audit, "exit"))[0], 0);
  } finally {
    if (sim && sim.exitCode === null && sim.signalCode === null) sim.kill();
    if (proxy) {
      proxy.closeAllConnections();
      await new Promise((r) => proxy.close(r));
    }
    if (api.exitCode === null && api.signalCode === null) {
      const exited = once(api, "exit");
      api.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
(async () => {
  const modes = process.argv.slice(2);
  assert(modes.every((m) => ["wave", "staggered"].includes(m)));
  for (const mode of modes.length ? modes : ["wave", "staggered"])
    await run(mode);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
