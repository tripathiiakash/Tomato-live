const { schedule } = require("./scheduling");
const { compatible } = require("./batching");
const {
  one,
  all,
  run,
  tx,
  check,
  actor,
  order,
  distance,
  trips,
  active,
} = require("./db");
const queue = (id, due) =>
  run("insert or replace into jobs values(?,?)", id, due);
function dispatch(id, now) {
  const o = order(id);
  run(
    "update offers set state='expired' where order_id=? and state='pending' and expires<=?",
    id,
    now,
  );
  run("delete from jobs where order_id=?", id);
  if (o.status !== "READY" || o.rider_id) return;
  const pending = one(
    "select expires from offers where order_id=? and state='pending'",
    id,
  );
  if (pending) return queue(id, pending.expires);
  const p = actor(o.restaurant_id),
    y = 0.046,
    x = y / Math.max(0.0001, Math.cos((p.lat * Math.PI) / 180));
  const candidates = all(
    `select a.id,a.lat,a.lng,a.capacity,
 (select max(expires) from offers where order_id=? and rider_id=a.id) last
 from geo g join actors a on a.rowid=g.key
 where g.s<=? and g.n>=? and g.w<=? and g.e>=? and seen>?
 and capacity>(select count(*) from orders where rider_id=a.id and ${active})+
 (select count(*) from offers where rider_id=a.id and state='pending' and expires>?)`,
    id,
    p.lat + y,
    p.lat - y,
    p.lng + x,
    p.lng - x,
    now - 60000,
    now,
  )
    .map((a) => {
      a.d = distance(a, p);
      return a;
    })
    .filter((a) => a.d <= 5000)
    .sort((a, b) => (a.last || 0) - (b.last || 0) || a.d - b.d);
  const chosen = candidates.find((a) => compatible(a, o, now));
  if (!chosen) return queue(id, now + 1000);
  run(
    "insert into offers values(?,?,?,?,'pending')",
    crypto.randomUUID(),
    id,
    chosen.id,
    now + 30000,
  );
  queue(id, now + 30000);
}
function accept(id, rider) {
  return tx(() => {
    const f = one("select * from offers where offer_id=?", id);
    check(f && f.rider_id === rider, "offer_missing", 404);
    const a = actor(rider),
      now = Date.now();
    check(f.state === "pending" && f.expires > now, "offer_unavailable");
    check(
      a.seen > now - 60000 && trips(rider).length < a.capacity,
      "unavailable",
    );
    check(compatible(a, order(f.order_id), now, id), "route_changed");
    check(
      run(
        "update orders set rider_id=?,changed=? where id=? and rider_id is null and status='READY'",
        rider,
        now,
        f.order_id,
      ).changes,
    );
    run("update offers set state='won' where offer_id=?", id);
    run("delete from jobs where order_id=?", f.order_id);
    return order(f.order_id);
  });
}
function tick(now = Date.now()) {
  for (const j of schedule(now)) {
    tx(() => {
      if (
        one("select 1 from jobs where order_id=? and due<=?", j.order_id, now)
      )
        dispatch(j.order_id, now);
    });
  }
}
module.exports = { queue, tick, accept };
