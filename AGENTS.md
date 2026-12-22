# Development guidance

- Preserve the exact evaluator API paths and required field names documented in README.md.
- Review the relevant implementation and tests before changing behavior.
- Verify atomic order assignment, capacity, offer expiration, payment verification and role/ownership constraints with automated tests.
- Keep dispatch work outside HTTP handlers. Keep job creation and state changes durable and consistent.
- Ground support answers in authorized order data. Treat unavailable facts as unknown.
- Prefer bounded changes. Use a separate branch for major database or architectural experiments.
- Run `npm test` and relevant simulator scenarios. Report tests that actually ran, observed results and remaining limitations.
- Keep secrets in local or hosting environment configuration, not source control.
- Update PROJECT_CONTEXT.md with meaningful changes, verified results and pending tasks.
