const { actor, distance } = require("./db");
const streams = new Map();
function snapshot(o) {
  const a = o.rider_id && actor(o.rider_id),
    p = actor(o.restaurant_id);
  const live =
    a &&
    a.seen > Date.now() - 60000 &&
    ["READY", "PICKED_UP"].includes(o.status);
  const meters = live
    ? o.status === "READY"
      ? distance(a, p) + distance(p, o)
      : distance(a, o)
    : null;
  return {
    ...o,
    location: live ? { lat: a.lat, lng: a.lng, at: a.seen } : null,
    eta_seconds: live
      ? Math.ceil(meters / 6) + (o.status === "READY" ? 60 : 0)
      : null,
  };
}
function push(res, o) {
  if (
    !res.write("event: update\ndata: " + JSON.stringify(snapshot(o)) + "\n\n")
  )
    res.end();
}
function publish(o) {
  for (const res of streams.get(o.id) || []) push(res, o);
  return o;
}
function subscribe(o, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  if (!streams.has(o.id)) streams.set(o.id, new Set());
  const set = streams.get(o.id);
  set.add(res);
  push(res, o);
  const timer = setInterval(
    () => push(res, require("./db").order(o.id)),
    10000,
  );
  res.on("close", () => {
    clearInterval(timer);
    set.delete(res);
    if (!set.size) streams.delete(o.id);
  });
}
function delay(o) {
  if (["DELIVERED", "CANCELLED"].includes(o.status)) return "closed";
  if (!o.paid) return "payment_pending";
  if (o.status === "PLACED") return "restaurant_confirmation_pending";
  if (o.status === "ACCEPTED") return "preparing";
  if (!o.rider_id) return "awaiting_rider";
  if (!o.location) return "location_stale";
  return o.status === "READY" ? "awaiting_pickup" : "in_transit";
}
// Small multinomial Naive Bayes router. Only server-side tools can produce facts.
const words = (s) => s.toLowerCase().match(/[a-z]+/g) || [];
const samples = {
  getTracking:
    "where is my order where is my rider track my delivery eta when will it arrive location status show me my order",
  explainDelay:
    "why is my order late why delayed delay taking so long slow stuck what happened still waiting overdue",
};
const vocab = new Set(words(Object.values(samples).join(" ")));
function ask(question, read) {
  const tokens = words(question).filter((w) => vocab.has(w));
  if (
    !tokens.some((w) => !["my", "is", "order", "it", "me", "what"].includes(w))
  )
    return { answer: "Ask about tracking or a delivery delay.", tools: [] };
  function score(s) {
    const train = words(s);
    return tokens.reduce(
      (v, w) =>
        v +
        Math.log(
          (1 + train.filter((t) => t === w).length) /
            (train.length + vocab.size),
        ),
      0,
    );
  }
  const tool = Object.keys(samples).sort(
    (a, b) => score(samples[b]) - score(samples[a]),
  )[0];
  const tools = {
    getTracking: () => ({ o: snapshot(read()) }),
    explainDelay: () => {
      const o = snapshot(read());
      return { o, reason: delay(o) };
    },
  };
  const { o, reason } = tools[tool]();
  const eta =
    o.eta_seconds === null
      ? "No live ETA available."
      : "Estimated arrival in " + Math.ceil(o.eta_seconds / 60) + " min.";
  const extra =
    tool === "explainDelay"
      ? " Current stage: " +
        reason.replaceAll("_", " ") +
        ". No further cause is verified."
      : "";
  return {
    answer: "Order " + o.id + " is " + o.status + ". " + eta + extra,
    status: o.status,
    location: o.location,
    eta_seconds: o.eta_seconds,
    delay_reason: reason,
    tools: ["readOrder", tool],
  };
}
module.exports = { publish, subscribe, ask, snapshot, delay };
