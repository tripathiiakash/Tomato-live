// Response documentation only. This module does not change runtime validation.
const str = { type: "string" };
const integer = { type: "integer" };
const nullable = (schema) => ({ ...schema, nullable: true });
const enumeration = (...values) => ({ type: "string", enum: values });
const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
});
const array = (items) => ({ type: "array", items });
const location = object({
  lat: { type: "number" },
  lng: { type: "number" },
  at: integer,
});
const status = enumeration(
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
);
const order = object({
  id: str,
  customer_id: str,
  restaurant_id: str,
  total: { type: "number" },
  status,
  paid: { type: "integer", enum: [0, 1] },
  rider_id: nullable(str),
  lat: { type: "number" },
  lng: { type: "number" },
  created: integer,
  changed: integer,
});
const tracking = object({
  ...order.properties,
  location: nullable(location),
  eta_seconds: nullable(integer),
});
const actor = object({ id: str, token: str });
const delay = enumeration(
  "closed",
  "payment_pending",
  "restaurant_confirmation_pending",
  "preparing",
  "awaiting_rider",
  "location_stale",
  "awaiting_pickup",
  "in_transit",
);
const itinerary = object({
  stops: array(
    object({ kind: enumeration("pickup", "delivery"), order_id: str }),
  ),
  distance_m: integer,
  max_detour_m: integer,
});
const schemas = {
  "/eval/actors": object({
    riders: array(object({ ...actor.properties, capacity: integer })),
    restaurants: array(actor),
    customers: array(actor),
  }),
  "/orders": order,
  "/orders/{id}/status": order,
  "/orders/{id}": tracking,
  "/payments/webhook": order,
  "/riders/{id}/location": object({ ok: { type: "boolean" } }),
  "/riders/{id}/offers": object({
    offers: array(object({ offer_id: str, order_id: str })),
  }),
  "/riders/{id}/offers/{offerId}/accept": order,
  "/riders/{id}/route": object({ route: nullable(itinerary) }),
  "/support/ask": object(
    {
      answer: str,
      status,
      location: nullable(location),
      eta_seconds: nullable(integer),
      delay_reason: delay,
      tools: array(str),
      routing: enumeration("gemini", "local"),
      fallback_reason: str,
    },
    ["answer", "tools"],
  ),
  "/ops/delays": array(object({ id: str, reason: delay })),
  "/ops/stale-assignments": array(
    object({
      id: str,
      rider_id: str,
      status: enumeration("READY", "PICKED_UP"),
      last_seen_at: nullable(integer),
      age_seconds: nullable(integer),
      reason: enumeration("location_stale"),
    }),
  ),
};
function describeResponses(paths) {
  for (const [path, methods] of Object.entries(paths)) {
    for (const op of Object.values(methods)) {
      if (path === "/api/orders/{id}/track") {
        op.responses[200].content = {
          "text/event-stream": {
            schema: str,
            example:
              'event: update\ndata: {"id":"example-order","customer_id":"example-customer","restaurant_id":"example-restaurant","total":100,"status":"READY","paid":1,"rider_id":null,"lat":25,"lng":87,"created":1760000000000,"changed":1760000001000,"location":null,"eta_seconds":null}\n\n',
          },
        };
        op.responses[200].description +=
          " Each data frame is the JSON object returned by GET /api/orders/{id}. Reconnect for latest snapshot.";
      } else {
        const schema = schemas[path.slice(4)];
        if (schema)
          op.responses[200].content = { "application/json": { schema } };
      }
      const errorContent = {
        "application/json": {
          schema: object({ error: object({ code: str }) }),
        },
      };
      op.responses[429].content = errorContent;
      op.responses.default.content = errorContent;
      if (path.endsWith("/accept") && op.requestBody)
        op.requestBody.required = false;
    }
  }
}
module.exports = { describeResponses };
