const { randomBytes, createSecretKey } = require("node:crypto");
const jwt = require("jsonwebtoken");
const secret = randomBytes(32).toString("hex");
const key = createSecretKey(Buffer.from(secret));
const token = jwt.sign({ sub: "fixture" }, secret, { expiresIn: "5m" });
function measure(k, n) {
  const start = performance.now();
  for (let i = 0; i < n; i++) jwt.verify(token, k, { algorithms: ["HS256"] });
  return Number((performance.now() - start).toFixed(2));
}
measure(secret, 100);
measure(key, 100);
for (let i = 0; i < 3; i++) {
  const result = { verifications: 2000 };
  for (const name of i % 2 ? ["cached", "string"] : ["string", "cached"])
    result[name + "_ms"] = measure(name === "cached" ? key : secret, 2000);
  console.log(JSON.stringify(result));
}
