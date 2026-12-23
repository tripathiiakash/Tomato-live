// Read-only post-run audit for a disposable local benchmark DB.
const assert = require("node:assert/strict");
const file = process.argv[2],
  target = Number(process.argv[3]);
assert(file && Number.isInteger(target) && target > 0);
const db = new (require("node:sqlite").DatabaseSync)(file, { readOnly: true });
const scalar = (sql) => db.prepare(sql).get().n;
try {
  const report = {
    orders: scalar("select count(*) n from orders"),
    delivered: scalar("select count(*) n from orders where status='DELIVERED'"),
    payments: scalar("select count(*) n from payments"),
    winning_offers: scalar("select count(*) n from offers where state='won'"),
    duplicate_winners: scalar(
      "select count(*) n from (select order_id from offers where state='won' group by order_id having count(*)>1)",
    ),
    missing_or_mismatched_winner: scalar(
      "select count(*) n from orders o where not exists (select 1 from offers f where f.order_id=o.id and f.state='won' and f.rider_id=o.rider_id)",
    ),
    remaining_pending_offers: scalar(
      "select count(*) n from offers where state='pending'",
    ),
    remaining_jobs: scalar("select count(*) n from jobs"),
    final_capacity_violations: scalar(
      "select count(*) n from actors a where role='rider' and (select count(*) from orders o where o.rider_id=a.id and o.status in ('READY','PICKED_UP'))>a.capacity",
    ),
  };
  console.log(JSON.stringify({ database_audit: report }));
  for (const key of ["orders", "delivered", "payments", "winning_offers"])
    assert.equal(report[key], target, key);
  for (const key of [
    "duplicate_winners",
    "missing_or_mismatched_winner",
    "remaining_pending_offers",
    "remaining_jobs",
    "final_capacity_violations",
  ])
    assert.equal(report[key], 0, key);
} finally {
  db.close();
}
