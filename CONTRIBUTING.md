# Contributing to Makegood

Thanks for your interest in Makegood. Start by reading the [product requirements](docs/PRD.md) and the [build plan](docs/BUILD_PLAN.md) so you know how the project is structured and what v1 covers.

## Requirements

- Node.js 22 or newer
- pnpm 10 (`corepack enable` will match the version in `package.json`)

## Local setup

```bash
pnpm install
```

Before opening a pull request, all three checks must pass:

```bash
pnpm lint
pnpm typecheck
pnpm test
```

To auto-format files with Prettier:

```bash
pnpm format
```

## Core engineering rules

Makegood handles merchant pricing and customer refunds, so a few rules apply everywhere:

1. **Integer money only.** Store money as a whole number in the smallest currency unit alongside its currency code. Never use floating-point numbers for money.
2. **Keep `packages/core` pure.** No network, database, clock, or random calls in `packages/core` (ESLint enforces this). Pass timestamps in explicitly.
3. **UTC half-open time ranges.** All timestamps are UTC, and ranges include the start and exclude the end (`[start, end)`).
4. **No AI in matching or math.** Plain, deterministic, tested code decides who was affected and how much they are owed.
5. **Human approval and safe side effects.** Never run a refund or price change without a recorded human approval, save intent to the database before calling an external API, and mark unclear refund outcomes as `needs_review` instead of guessing.
6. **No PII or secrets.** Do not store customer names, emails, or addresses, and never commit secrets.
7. **Strict TypeScript and real tests.** Keep strict mode clean (no `any`), add unit and property-based tests alongside code changes, and never skip or weaken existing tests to make a change pass.

## Pull requests

- Keep changes focused on one task or issue at a time.
- Explain what changed, why, and how you tested it.
- Wait for CI (`pnpm lint`, `pnpm typecheck`, `pnpm test`) to pass.

## License

By contributing to Makegood, you agree that your contributions will be licensed under the [Apache-2.0 License](LICENSE).
