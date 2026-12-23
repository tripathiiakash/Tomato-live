// Synthetic-only probe. Print aggregate routing diagnostics, never actor data.
const assert = require("node:assert/strict");
const { actors, create, status, api } = require("../client");
async function main() {
  if (
    !process.env.BASE?.startsWith("https://") ||
    process.env.LIVE_TEST_CONFIRM !== "yes"
  )
    throw Error("guard");
  const {
    customers: [owner, other],
    restaurants: [shop],
  } = await actors(0, 2);
  const o = await create(owner, shop);
  try {
    const query = (actor, question, expected = 200) =>
      api("support/ask", actor, { question, order_id: o.id }, {}, expected);
    await query(other, "where is my order?", 403);
    for (const [q, tool] of [
      ["where is my order?", "getTracking"],
      ["why is it late?", "explainDelay"],
    ]) {
      const a = await query(owner, q);
      assert.equal(a.status, "PLACED");
      assert.equal(a.eta_seconds, null);
      assert.equal(a.tools[1], tool);
      if (tool === "explainDelay")
        assert.equal(a.delay_reason, "payment_pending");
      console.log(
        JSON.stringify({
          tool,
          routing: a.routing,
          fallback: a.fallback_reason,
          grounded: true,
        }),
      );
      if (a.routing !== "gemini") process.exitCode = 1;
    }
  } finally {
    await status(o, owner, "CANCELLED");
    assert.equal((await api("orders/" + o.id, owner)).status, "CANCELLED");
    console.log("PASS synthetic order closed");
  }
}
main().catch(() => {
  console.error(
    "Support probe failed. Check deployment and synthetic cleanup.",
  );
  process.exitCode = 1;
});
