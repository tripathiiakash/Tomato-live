const {
  api,
  actors,
  create,
  pay,
  status,
  rider,
  sleep,
  near,
  base,
} = require("./client");
async function main() {
  const {
    customers: [c],
    restaurants: [r],
    riders: [a],
  } = await actors(1);
  const o = await create(c, r);
  console.log("Created", o.id);
  await status(o, r, "ACCEPTED", 409);
  await pay(o);
  await pay(o, 409);
  console.log("Blocked unpaid acceptance and payment replay");
  await status(o, r, "ACCEPTED");
  await status(o, r, "READY");
  const controller = new AbortController();
  const stream = await fetch(base + "/api/orders/" + o.id + "/track", {
    headers: { authorization: "Bearer " + c.token },
    signal: controller.signal,
  });
  if (!stream.ok) throw Error("SSE " + stream.status);
  const log = (async () => {
    try {
      for await (const chunk of stream.body)
        process.stdout.write(Buffer.from(chunk));
    } catch (e) {
      if (e.name !== "AbortError") throw e;
    }
  })();
  try {
    let f;
    for (let i = 0; i < 40 && !f; i++) {
      await sleep(250);
      f = (await rider(a, "offers")).offers.find((f) => f.order_id === o.id);
    }
    if (!f) throw Error("No offer for demo rider. Use an isolated database.");
    await rider(a, "offers/" + f.offer_id + "/accept", {});
    await status(o, a, "PICKED_UP");
    for (let i = 1; i <= 2; i++) {
      await sleep(5000);
      await rider(a, "location", { ...near, lat: near.lat + 0.004 * i });
      console.log(
        await api("support/ask", c, {
          order_id: o.id,
          question: i === 1 ? "where is my order?" : "why is it late?",
        }),
      );
    }
    await status(o, a, "DELIVERED");
    await sleep(300);
  } finally {
    controller.abort();
    await log;
  }
}
main();
