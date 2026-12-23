process.env.DB = ":memory:";
process.env.SURGE_SCHEDULING = "true";
const assert = require("node:assert/strict");
const { run, one, actor } = require("./db");
const { queue, tick } = require("./dispatch");
const { schedule, freeSlots, bonus } = require("./scheduling");
const now = 100000;
for (const [id, role, lat] of [
  ["hot", "restaurant", 0],
  ["quiet", "restaurant", 0.03],
  ["user", "customer", 0],
  ["r", "rider", 0.015],
]) {
  run("insert into actors values(?,?,?,?,?,?)", id, role, 1, lat, 0, now);
}
const r = actor("r"),
  hot = actor("hot");
run("insert into geo values(?,?,?,?,?)", r.rowid, r.lat, r.lat, 0, 0);
function add(id, shop, age) {
  run(
    "insert into orders(id,restaurant_id,customer_id,status,paid,changed) values(?,?, 'user','READY',1,?)",
    id,
    shop,
    now - age,
  );
  queue(id, now);
}
add("old", "quiet", 500);
add("a", "hot", 0);
add("b", "hot", 0);
const first = () => schedule(now)[0].order_id;
assert.equal(bonus(100, 1), 10000);
assert.equal(bonus(10, 0), 0);
assert.equal(first(), "a");
process.env.SURGE_SCHEDULING = "false";
assert.equal(first(), "old");
process.env.SURGE_SCHEDULING = "true";
run("update actors set capacity=2 where id='r'");
assert.equal(first(), "old");
run("update actors set capacity=1 where id='r'");
run("update orders set changed=? where id='old'", now - 11000);
assert.equal(first(), "old");
run("update orders set changed=? where id='old'", now - 500);
tick(now);
assert.equal(one("select order_id from offers").order_id, "a");
assert.equal(freeSlots(hot, now), 0);
assert.equal(freeSlots(hot, now + 30000), 1);
assert.equal(freeSlots(hot, now + 60000), 0);
run("update offers set state='won'");
run("update orders set rider_id='r' where id='a'");
assert.equal(freeSlots(hot, now), 0);
run("update orders set status='DELIVERED' where id='a'");
assert.equal(freeSlots(hot, now), 1);
for (let i = 0; i < 160; i++) add("new" + i, "hot", 0);
queue("old", now - 1);
assert.equal(first(), "old");
assert.equal(schedule(now).length, 50);
console.log(
  "PASS demand, shared rider, recovery, aging, FIFO reserve, active/pending/expired/offline slots",
);
