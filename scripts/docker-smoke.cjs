// CI-only smoke against an isolated image and a uniquely named disposable volume.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const name = "tomato-ci-" + randomUUID();
const volume = name + "-data";
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
  }).trim();
async function main() {
  docker("volume", "create", volume);
  docker(
    "run",
    "--detach",
    "--name",
    name,
    "-p",
    "127.0.0.1::3000",
    "--mount",
    "type=volume,source=" + volume + ",target=/data",
    "-e",
    "JWT_SECRET=" + randomUUID(),
    "-e",
    "WEBHOOK_SECRET=" + randomUUID(),
    "-e",
    "EVAL_ENABLED=true",
    "-e",
    "PORT=3000",
    "tomato-ci",
  );
  let base;
  function endpoint() {
    return "http://" + docker("port", name, "3000/tcp").split("\n")[0];
  }
  base = endpoint();
  async function health() {
    let lastFailure = "no response";
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + "/health", {
          signal: AbortSignal.timeout(1000),
        });
        if (r.ok && (await r.json()).ok === 1) return;
        lastFailure = "HTTP " + r.status;
      } catch (e) {
        lastFailure = e.cause?.code || e.name;
      }
      await sleep(250);
    }
    throw Error("Container did not become healthy: " + lastFailure);
  }
  async function api(path, body, token, extra = {}) {
    const r = await fetch(base + "/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(r.status, 200);
    return r.json();
  }
  await health();
  console.log("PASS container initially healthy");
  const uid = docker(
    "exec",
    name,
    "sh",
    "-c",
    "awk '/^Uid:/{print $2}' /proc/1/status",
  );
  assert(Number(uid) > 0, "API process must not run as root");
  assert.equal((await fetch(base + "/docs/")).status, 200);
  const {
    restaurants: [r],
    customers: [c],
  } = await api("eval/actors", {
    riders: 0,
    restaurants: 1,
    customers: 1,
    near: { lat: 25, lng: 87 },
    rider_capacity: 2,
  });
  const order = await api(
    "orders",
    { restaurant_id: r.id, total: 100 },
    c.token,
    { "Idempotency-Key": randomUUID() },
  );
  docker("restart", name);
  // A dynamically allocated published port can change after a restart.
  base = endpoint();
  await health();
  console.log("PASS container healthy after restart");
  const restored = await api("orders/" + order.id, undefined, c.token);
  assert.equal(restored.id, order.id);
  assert.equal(restored.status, "PLACED");
  console.log(
    "PASS Docker health, docs, non-root API process and volume persistence across restart",
  );
}
main()
  .catch((e) => {
    console.error(e.name, e.code || e.message);
    // Only ephemeral test container output; no production credentials.
    try {
      console.error(
        docker(
          "inspect",
          "--format",
          "{{.State.Status}} {{.State.ExitCode}}",
          name,
        ),
      );
    } catch {}
    try {
      console.error(docker("logs", "--tail", "20", name));
    } catch {}
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      docker("rm", "-f", name);
    } catch {}
    try {
      docker("volume", "rm", volume);
    } catch {}
  });
