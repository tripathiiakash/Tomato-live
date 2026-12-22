const db = new (require("node:sqlite").DatabaseSync)(
  process.env.DB || "local.db",
);
db.exec(`pragma journal_mode=WAL; pragma busy_timeout=3000;
create table if not exists actors(id text unique,role text,capacity integer,lat real,lng real,seen integer);
create virtual table if not exists geo using rtree(key,s,n,w,e);
create table if not exists orders(id text primary key,customer_id text references actors(id),restaurant_id text references actors(id),total real,status text,paid integer default 0,rider_id text references actors(id),lat real,lng real,created integer,changed integer,idem text,request text,unique(customer_id,idem));
create index if not exists trips on orders(rider_id,status);
create table if not exists payments(id text primary key,order_id text unique references orders(id));
create table if not exists jobs(order_id text primary key references orders(id),due integer);
create index if not exists due on jobs(due);
create table if not exists offers(offer_id text primary key, order_id text references orders(id), rider_id text references actors(id),expires integer,state text);
create unique index if not exists single on offers(order_id) where state='pending';
create unique index if not exists winner on offers(order_id) where state='won';
create index if not exists inbox on offers(rider_id,state);
create index if not exists history on offers(order_id,rider_id);`);
const cache = new Map();
function stmt(sql) {
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}
const one = (s, ...p) => stmt(s).get(...p),
  all = (s, ...p) => stmt(s).all(...p),
  run = (s, ...p) => stmt(s).run(...p);
function tx(fn) {
  db.exec("begin immediate");
  try {
    const result = fn();
    db.exec("commit");
    return result;
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
}
function check(ok, code = "conflict", status = 409) {
  if (!ok) throw Object.assign(new Error(code), { status });
}
function actor(id) {
  return one("select rowid,* from actors where id=?", id);
}
function order(id) {
  let o = one("select * from orders where id=?", id);
  check(o, "order_missing", 404);
  delete o.request;
  delete o.idem;
  return o;
}
function distance(a, b) {
  const r = Math.PI / 180;
  return (
    12742000 *
    Math.asin(
      Math.min(
        1,
        Math.sqrt(
          Math.sin(((a.lat - b.lat) * r) / 2) ** 2 +
            Math.cos(a.lat * r) *
              Math.cos(b.lat * r) *
              Math.sin(((a.lng - b.lng) * r) / 2) ** 2,
        ),
      ),
    )
  );
}
const active = "status in ('READY','PICKED_UP')";
const trips = (id) =>
  all("select * from orders where rider_id=? and " + active, id);
module.exports = {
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
};
