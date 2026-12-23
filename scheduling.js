const { all, active, distance } = require("./db");

// Pressure is an ordering hint. Only dispatch may reserve a slot.
function freeSlots(p, now) {
  const y = 0.046,
    x = y / Math.max(0.0001, Math.cos((p.lat * Math.PI) / 180));
  return all(
    `select a.lat,a.lng,a.capacity-
 (select count(*) from orders where rider_id=a.id and ${active})-
 (select count(*) from offers where rider_id=a.id and state='pending' and expires>?) slots
 from geo g join actors a on a.rowid=g.key
 where g.s<=? and g.n>=? and g.w<=? and g.e>=? and a.seen>?`,
    now,
    p.lat + y,
    p.lat - y,
    p.lng + x,
    p.lng - x,
    now - 60000,
  ).reduce(
    (sum, r) => sum + (distance(p, r) <= 5000 ? Math.max(0, r.slots) : 0),
    0,
  );
}
function bonus(demand, slots) {
  return slots > 0 && demand > slots
    ? Math.min(10000, 2000 * (demand / slots - 1))
    : 0;
}
function schedule(now) {
  const fifo = () =>
    all(
      "select order_id from jobs where due<=? order by due,rowid limit 50",
      now,
    );
  if (process.env.SURGE_SCHEDULING === "false") return fifo();
  const rows = all(
    `select j.order_id,j.due,o.changed,a.lat,a.lng
 from jobs j join orders o on o.id=j.order_id join actors a on a.id=o.restaurant_id
 where j.due<=? and o.status='READY' and o.rider_id is null
 and not exists(select 1 from offers f where f.order_id=o.id and f.state='pending' and f.expires>?)
 order by j.due,j.rowid limit 150`,
    now,
    now,
  );
  if (rows.length < 2) return fifo();
  const scores = new Map();
  for (const r of rows) {
    const key = r.lat + "," + r.lng;
    if (!scores.has(key)) {
      const demand = rows.filter((o) => distance(r, o) <= 2000).length;
      scores.set(key, demand > 1 ? bonus(demand, freeSlots(r, now)) : 0);
    }
    // changed is READY time and remains unchanged on requeue.
    r.score = now - r.changed + scores.get(key);
  }
  // Under backlog reserve ten oldest due jobs, regardless of pressure.
  const protectedCount = rows.length > 50 ? 10 : 0;
  return rows
    .slice(0, protectedCount)
    .concat(rows.slice(protectedCount).sort((a, b) => b.score - a.score))
    .slice(0, 50);
}
module.exports = { schedule, freeSlots, bonus };
