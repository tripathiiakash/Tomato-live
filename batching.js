const { actor, distance, trips, one, active } = require("./db");
const enabled = process.env.ROUTE_BATCHING !== "false";
const permutations = (xs) => (xs.length === 2 ? [xs, [xs[1], xs[0]]] : [xs]);

// Each order contributes a drop and, until picked up, a collection.
// Both collections precede either drop so the pair actually shares a trip.
function plan(start, orders, shop = actor, enforce = true) {
  if (orders.length !== 2) return null;
  const pickups = orders
    .filter((o) => o.status === "READY")
    .map((o) => ({
      kind: "pickup",
      order_id: o.id,
      point: shop(o.restaurant_id),
    }));
  const drops = orders.map((o) => ({
    kind: "delivery",
    order_id: o.id,
    point: o,
  }));
  const solo = orders.map((o) => {
    const p = pickups.find((s) => s.order_id === o.id)?.point || start;
    return distance(start, p) + distance(p, o);
  });
  let best = null;
  for (const ps of permutations(pickups))
    for (const ds of permutations(drops)) {
      let prev = start,
        total = 0,
        maxExtra = 0;
      const stops = [...ps, ...ds];
      const arrivals = new Map();
      let dwell = 0;
      for (const s of stops) {
        total += distance(prev, s.point);
        prev = s.point;
        if (s.kind === "pickup") dwell += 60;
        else {
          arrivals.set(s.order_id, Math.ceil(total / 6) + dwell);
          dwell += 30;
        }
        if (s.kind === "delivery")
          maxExtra = Math.max(
            maxExtra,
            total - solo[orders.findIndex((o) => o.id === s.order_id)],
          );
      }
      const extra = total - solo[0];
      if (enforce && (maxExtra > 750 || total - Math.min(...solo) > 1500))
        continue;
      if (!best || total < best.distance_m)
        best = {
          arrivals,
          distance_m: total,
          incremental_m: extra,
          max_detour_m: maxExtra,
          stops: stops.map(({ kind, order_id }) => ({ kind, order_id })),
        };
    }
  return best;
}
function compatible(a, o, now, exclude = "") {
  if (!enabled || a.capacity !== 2) return true;
  // For capacity two the caller already checked that at most one other
  // slot is occupied. Fetch just the fields consumed by plan().
  const existing = one(
    `select id,restaurant_id,lat,lng,status from orders where rider_id=? and ${active}
     union all
     select o.id,o.restaurant_id,o.lat,o.lng,o.status from offers f join orders o on o.id=f.order_id
     where f.rider_id=? and f.state='pending' and f.expires>? and f.offer_id<>? limit 1`,
    a.id,
    a.id,
    now,
    exclude,
  );
  return !existing || !!plan(a, [existing, o]);
}
function remaining(id) {
  const a = actor(id);
  if (!enabled || a.capacity !== 2) return null;
  // Accepted work stays visible after movement, even beyond admission limits.
  const pair = trips(id).sort((x, y) => x.id.localeCompare(y.id));
  const route = plan(a, pair) || plan(a, pair, actor, false);
  return route;
}
function routeFor(id) {
  const route = remaining(id);
  if (!route) return null;
  return {
    stops: route.stops,
    distance_m: Math.round(route.distance_m),
    max_detour_m: Math.round(route.max_detour_m),
  };
}
module.exports = { plan, compatible, routeFor, remaining };
