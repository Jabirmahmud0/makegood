# Instructions for coding agents

Read `docs/PRD.md` for what Makegood does and `docs/BUILD_PLAN.md` for the order of work.

## How to work

- Do **one step** of the build plan at a time, then stop. Do not start the next step.
- Before writing code, explain the approach in a few plain sentences.
- Write the tests in the same step as the code.
- After the code, explain how it works so the owner could describe it in an interview.
- If the PRD is unclear or seems wrong, ask. Do not guess about money, matching or approvals.
- Do not add a dependency without saying why it is needed.

## Rules that must never be broken

1. Money is a whole number in the smallest currency unit, stored with its currency code. Never use floating-point numbers for money.
2. `packages/core` contains pure functions. It has no network, database, clock or random calls. Pass the current time in.
3. AI never decides who was affected or how much they are owed.
4. No refund or price change runs without a recorded approval by a person.
5. Save the intent to the database before calling an outside service.
6. If the result of a refund is unknown, mark it `needs_review`. Never guess and never blindly retry.
7. Never store customer names, emails or addresses.
8. Never write secrets into code, logs, tests or commits.
9. Never delete, skip or weaken a test to make it pass.

## Code style

- TypeScript in strict mode. No `any`.
- Small files with clear names. Comments explain why, not what.
- Times are UTC. Time ranges include the start and exclude the end.

## Checks

Before every commit, these must pass:

```bash
pnpm lint
pnpm typecheck
pnpm test
```

## Commits

- One commit per completed step, using the message in the build plan.
- Messages contain a subject and, if useful, a short body. No trailers.
- Present the commit message in a fenced `text` code block so it can be copied in one click.
- Show the changed files and wait for approval before committing or pushing.
- Never force-push or rewrite pushed history.
