const express = require("express"),
  jwt = require("jsonwebtoken"),
  z = require("zod"),
  ui = require("swagger-ui-express"),
  { createHmac, timingSafeEqual, createSecretKey } = require("node:crypto");
const { one, all, run, tx, check, actor, order } = require("./db");
const { queue, tick, accept } = require("./dispatch");
const {
  publish,
  publishLocation,
  subscribe,
  ask,
  snapshot,
  delay,
} = require("./tracking");
const { JWT_SECRET, WEBHOOK_SECRET, EVAL_ENABLED } = process.env;
if (!WEBHOOK_SECRET || !(JWT_SECRET?.length >= 32))
  throw Error("Set WEBHOOK_SECRET and a 32+ character JWT_SECRET");
// Reuse the same HS256 bytes across requests.
const jwtKey = createSecretKey(Buffer.from(JWT_SECRET));
const app = express(),
  paths = {},
  limits = require("./limiter").createLimiter({
    legacy: process.env.TOKEN_BUCKETS === "false",
  });
function admit(res, path, identity) {
  const retry = limits.take(path, identity);
  if (retry) {
    res.set("Retry-After", String(retry));
    check(false, "rate_limited", 429);
  }
}
app.use(
  express.json({
    limit: "32kb",
    inflate: false,
    verify: (req, res, b) => (req.raw = b),
  }),
);
app.get("/health", (_, r) => r.json(one("select 1 as ok")));
function route(path, schema, roles, fn) {
  const method = schema ? "post" : "get",
    params = [...path.matchAll(/:(\w+)/g)].map((m) => ({
      name: m[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
  const header =
    path === "/orders"
      ? "Idempotency-Key"
      : path.includes("webhook")
        ? "X-Signature"
        : null;
  if (header)
    params.push({
      name: header,
      in: "header",
      required: true,
      schema: { type: "string" },
    });
  paths["/api" + path.replace(/:(\w+)/g, "{$1}")] = {
    [method]: {
      summary: roles || "Evaluation",
      parameters: params,
      security: roles ? [{ jwt: [] }] : [],
      requestBody: schema
        ? {
            required: true,
            content: {
              "application/json": {
                schema: z.toJSONSchema(schema, {
                  io: "input",
                  target: "openapi-3.0",
                }),
              },
            },
          }
        : undefined,
      responses: {
        200: {
          description: path.endsWith("track")
            ? "SSE update stream with own ETA in seconds including preceding batch stops when enabled. Null without a live assigned rider."
            : "Success",
        },
        429: {
          description: "Rate limited (error.code = rate_limited)",
          headers: {
            "Retry-After": {
              description: "Seconds until retry",
              schema: { type: "integer", minimum: 1 },
            },
          },
        },
        default: { description: "error.code" },
      },
    },
  };
  app[method]("/api" + path, (req, res) => {
    let u = {};
    if (roles) {
      try {
        u = jwt.verify(
          (req.headers.authorization || "").replace(/^Bearer /i, ""),
          jwtKey,
          { algorithms: ["HS256"] },
        );
      } catch {
        admit(res, "invalid-auth", req.ip);
        check(false, "unauthorized", 401);
      }
      check(
        roles.split(" ").includes(u.role) &&
          (!req.params.id ||
            !path.startsWith("/riders") ||
            req.params.id === u.sub),
        "forbidden",
        403,
      );
    }
    admit(res, path, roles ? u.sub : req.ip);
    const result = fn(
      schema ? schema.parse(req.body) : null,
      u.sub,
      req.params,
      req,
      res,
      u.role,
    );
    if (result instanceof Promise)
      return result.then((value) => res.json(value));
    if (result !== undefined) res.json(result);
  });
}
const point = z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  id = z.string().min(1).max(150),
  n = z.int().min(0).max(500),
  money = z.number().positive().max(1e9);
function ping(a, p) {
  run(
    "update actors set lat=?,lng=?,seen=? where id=?",
    p.lat,
    p.lng,
    Date.now(),
    a.id,
  );
  run(
    "insert or replace into geo values(?,?,?,?,?)",
    a.rowid,
    p.lat,
    p.lat,
    p.lng,
    p.lng,
  );
}
route(
  "/eval/actors",
  z.object({
    riders: n,
    restaurants: n,
    customers: n,
    near: point,
    rider_capacity: z.int().min(1).max(10).default(2),
  }),
  "",
  (b) =>
    tx(() => {
      check(EVAL_ENABLED === "true", "disabled", 404);
      function create(role) {
        const sub = crypto.randomUUID(),
          capacity = role === "rider" ? b.rider_capacity : undefined;
        run(
          "insert into actors values(?,?,?,?,?,null)",
          sub,
          role,
          capacity || 0,
          b.near.lat,
          b.near.lng,
        );
        if (capacity) ping(actor(sub), b.near);
        return {
          id: sub,
          capacity,
          token: jwt.sign({ sub, role }, jwtKey, { expiresIn: "24h" }),
        };
      }
      return Object.fromEntries(
        ["riders", "restaurants", "customers"].map((k) => [
          k,
          Array.from({ length: b[k] }, () => create(k.slice(0, -1))),
        ]),
      );
    }),
);
route(
  "/orders",
  z.object({
    restaurant_id: id,
    total: money,
    delivery_location: point.optional(),
  }),
  "customer",
  (b, user, p, req) =>
    tx(() => {
      const key = id.parse(req.get("Idempotency-Key")),
        request = JSON.stringify(b);
      const old = one(
        "select id,request from orders where customer_id=? and idem=?",
        user,
        key,
      );
      if (old) {
        check(old.request === request, "key_reused");
        return order(old.id);
      }
      const a = actor(b.restaurant_id);
      check(a?.role === "restaurant", "restaurant_missing", 404);
      const loc = b.delivery_location || actor(user),
        oid = crypto.randomUUID(),
        now = Date.now();
      run(
        "insert into orders values(?,?,?,?,'PLACED',0,null,?,?,?,?,?,?)",
        oid,
        user,
        a.id,
        b.total,
        loc.lat,
        loc.lng,
        now,
        now,
        key,
        request,
      );
      return order(oid);
    }),
);
route(
  "/payments/webhook",
  z.object({
    id,
    type: z.literal("payment.succeeded"),
    data: z.object({ order_id: id, amount: money }),
  }),
  "",
  (b, _, p, req) => {
    const m = /^t=(\d{10}),\s*v1=([a-fA-F0-9]{64})$/.exec(
      req.get("X-Signature") || "",
    );
    check(
      m &&
        Math.abs(Date.now() / 1000 - Number(m[1])) <= 300 &&
        timingSafeEqual(
          Buffer.from(m[2], "hex"),
          createHmac("sha256", WEBHOOK_SECRET)
            .update(m[1] + ".")
            .update(req.raw)
            .digest(),
        ),
      "invalid_signature",
      401,
    );
    return publish(
      tx(() => {
        const o = order(b.data.order_id);
        check(
          !o.paid &&
            o.status === "PLACED" &&
            o.total === b.data.amount &&
            !one("select id from payments where id=?", b.id),
          "invalid_or_replayed_payment",
        );
        run("insert into payments values(?,?)", b.id, o.id);
        run("update orders set paid=1 where id=?", o.id);
        return order(o.id);
      }),
    );
  },
);
route(
  "/orders/:id/status",
  z.object({
    status: z.enum([
      "ACCEPTED",
      "READY",
      "PICKED_UP",
      "DELIVERED",
      "CANCELLED",
    ]),
  }),
  "admin customer restaurant rider",
  ({ status: s }, user, { id }, req, res, role) =>
    publish(
      tx(() => {
        const o = order(id),
          admin = role === "admin",
          shop = user === o.restaurant_id,
          rider = user === o.rider_id;
        check(
          admin ||
            (s === "CANCELLED"
              ? shop || user === o.customer_id
              : ["ACCEPTED", "READY"].includes(s)
                ? shop
                : rider),
          "forbidden",
          403,
        );
        check(
          s === "CANCELLED"
            ? ["PLACED", "ACCEPTED"].includes(o.status) ||
                (admin && o.status === "READY")
            : o.paid &&
                {
                  PLACED: "ACCEPTED",
                  ACCEPTED: "READY",
                  READY: "PICKED_UP",
                  PICKED_UP: "DELIVERED",
                }[o.status] === s &&
                (s !== "PICKED_UP" || o.rider_id),
          "illegal_transition",
        );
        run(
          "update orders set status=?,changed=? where id=?",
          s,
          Date.now(),
          id,
        );
        if (s === "READY") queue(id, Date.now());
        if (s === "CANCELLED") {
          run("delete from jobs where order_id=?", id);
          run(
            "update offers set state='cancelled' where order_id=? and state='pending'",
            id,
          );
        }
        return order(id);
      }),
    ),
);
route("/riders/:id/location", point, "rider", (b, user) => {
  tx(() => ping(actor(user), b));
  publishLocation(user);
  return { ok: true };
});
route("/riders/:id/route", null, "rider", (_, user) => ({
  route: require("./batching").routeFor(user),
}));
paths["/api/riders/{id}/route"].get.summary =
  "Own two-order itinerary, or null without an active pair";
paths["/api/riders/{id}/route"].get.responses[200].description =
  "route is null or contains ordered stops (kind pickup or delivery, order_id), distance_m and max_detour_m. Re-read after a status or location change.";
route("/riders/:id/offers", null, "rider", (_, user) => ({
  offers: all(
    "select offer_id,order_id from offers where rider_id=? and state='pending' and expires>?",
    user,
    Date.now(),
  ),
}));
route(
  "/riders/:id/offers/:offerId/accept",
  z.object({}).default({}),
  "rider",
  (_, user, p) => publish(accept(p.offerId, user)),
);
function read(id, user, role) {
  const o = order(id);
  check(
    role === "admin" ||
      [o.customer_id, o.restaurant_id, o.rider_id].includes(user),
    "forbidden",
    403,
  );
  return o;
}
route(
  "/orders/:id",
  null,
  "admin restaurant rider customer",
  (_, user, p, req, res, role) => snapshot(read(p.id, user, role)),
);
route(
  "/orders/:id/track",
  null,
  "customer admin",
  (_, user, p, req, res, role) => subscribe(read(p.id, user, role), res),
);
route(
  "/support/ask",
  z.object({ order_id: id, question: z.string().min(1).max(500) }),
  "customer admin",
  (b, user, p, req, res, role) =>
    ask(b.question, () => read(b.order_id, user, role)),
);
route("/ops/delays", null, "admin", () =>
  all(
    "select id from orders where status not in ('DELIVERED','CANCELLED') limit 500",
  ).map(({ id }) => ({ id, reason: delay(snapshot(order(id))) })),
);
// An accepted assignment has custody implications. Report stale ones to ops
// without mutating the assignment, payment, offer or job.
route("/ops/stale-assignments", null, "admin", () => {
  const now = Date.now();
  return all(
    `select o.id, o.rider_id, o.status, a.seen as last_seen_at
      from orders o left join actors a on a.id=o.rider_id
      where o.rider_id is not null and o.status in ('READY','PICKED_UP')
        and (a.seen is null or a.seen<=?)
      order by a.seen, o.id limit 500`,
    now - 60000,
  ).map(({ last_seen_at, ...o }) => ({
    ...o,
    last_seen_at,
    age_seconds:
      last_seen_at === null
        ? null
        : Math.max(0, Math.floor((now - last_seen_at) / 1000)),
    reason: "location_stale",
  }));
});
paths["/api/ops/stale-assignments"].get.summary =
  "Admin-only read of up to 500 stale assigned orders; oldest fix first; no reassignment";
require("./openapi").describeResponses(paths);
const spec = {
  openapi: "3.0.3",
  info: { title: "Tomato Live", version: "1.0" },
  paths,
  components: { securitySchemes: { jwt: { type: "http", scheme: "bearer" } } },
};
app.get("/openapi.json", (_, r) => r.json(spec));
app.use("/docs", ui.serve, ui.setup(spec));
app.use(() => check(false, "not_found", 404));
app.use((e, req, res, next) => {
  const status = e instanceof z.ZodError ? 400 : e.status || 500;
  if (status === 500) console.error(e);
  res.status(status).json({
    error: {
      code:
        status === 500
          ? "internal"
          : status === 400
            ? "invalid_input"
            : e.message,
    },
  });
});
setInterval(() => limits.sweep(), 30000).unref();
setInterval(() => {
  try {
    tick();
  } catch (e) {
    console.error(e);
  }
}, 100).unref();
module.exports = app.listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
