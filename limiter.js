// [burst, tokens per minute]. Keys use route templates, never raw URLs.
const policies = {
  "/support/ask": [12, 60],
  "/eval/actors": [30, 30],
  "/payments/webhook": [600, 3000],
  "/riders/:id/location": [20, 120],
  "/riders/:id/offers": [60, 600],
  "/orders/:id/track": [20, 60],
  "invalid-auth": [60, 120],
};
function createLimiter({
  clock = () => performance.now(),
  max = 20000,
  legacy = false,
} = {}) {
  const buckets = new Map(),
    start = clock(),
    idle = 120000;
  // Map iteration is in last-use order. Every policy fully refills within 60 s.
  function sweep(now = clock()) {
    for (const [key, b] of buckets) {
      if (now - b.at < idle) break;
      buckets.delete(key);
    }
  }
  function take(path, identity) {
    const now = clock(),
      key = path + "|" + identity;
    let b = buckets.get(key);
    if (!b) {
      if (buckets.size >= max) sweep(now);
      if (buckets.size >= max)
        return Math.max(
          1,
          Math.ceil((buckets.values().next().value.at + idle - now) / 1000),
        );
    } else buckets.delete(key);
    const [burst, rate] = policies[path] || [1000, 3000];
    const window = Math.floor((now - start) / 60000);
    const limit =
      path === "/support/ask" ? 60 : path === "/eval/actors" ? 30 : 3000;
    const tokens = legacy
      ? b?.window === window
        ? b.tokens
        : limit
      : b
        ? Math.min(burst, b.tokens + ((now - b.at) * rate) / 60000)
        : burst;
    buckets.set(key, {
      tokens: tokens >= 1 ? tokens - 1 : tokens,
      at: now,
      window,
    });
    if (tokens >= 1) return 0;
    return Math.max(
      1,
      Math.ceil(
        legacy
          ? ((window + 1) * 60000 - (now - start)) / 1000
          : ((1 - tokens) * 60) / rate,
      ),
    );
  }
  return { take, sweep, size: () => buckets.size };
}
module.exports = { createLimiter };
