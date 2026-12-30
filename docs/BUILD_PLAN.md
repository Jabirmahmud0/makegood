# Build plan

Each step is one working change and one commit. The milestones match section 13 of the [PRD](PRD.md).

**Prompt to use for each step:**

> Read AGENTS.md, then do step 1.1 of docs/BUILD_PLAN.md. Only that step. Explain your approach first, and show me the tests passing before you commit.

M0 to M2 are planned in detail. Later milestones list the steps, and should be detailed when you reach them, using what you have learned.

---

## M0: Foundation

| Step | Build | Done when | Commit |
|---|---|---|---|
| 0.1 | pnpm workspace with a shared strict TypeScript config and an empty `packages/core` | `pnpm install` and `pnpm typecheck` pass | `chore: set up pnpm workspace and strict TypeScript` |
| 0.2 | Linting and formatting | `pnpm lint` passes | `chore: add linting and formatting` |
| 0.3 | Vitest and fast-check, with one real test for a small helper | `pnpm test` passes | `test: set up Vitest and fast-check` |
| 0.4 | GitHub Actions running lint, typecheck and tests | The check is green on GitHub | `ci: run checks on every push` |
| 0.5 | Apache-2.0 license and a short contribution guide | Both files exist and are linked from the README | `docs: add license and contribution guide` |

Use current stable versions. If a tool does not support the newest TypeScript yet, use the latest version it supports.

## M1: Core engine

Everything here lives in `packages/core`.

| Step | Build | Done when | Commit |
|---|---|---|---|
| 1.1 | `Money` type: whole-number amount plus currency. Add, subtract, multiply by quantity, compare | Mixing currencies throws an error | `feat(core): add money type` |
| 1.2 | Percentages as basis points, with half-up rounding | Rounding examples below pass | `feat(core): add percentage and rounding rules` |
| 1.3 | Price history: build intervals from a snapshot and a list of changes | Repeated and out-of-order changes give the same result | `feat(core): build price history intervals` |
| 1.4 | Uncertain change times: earliest and latest possible | An interval reports its certain and uncertain parts | `feat(core): support uncertain change times` |
| 1.5 | Exposure windows for an incident, including the grace period | A price that was wrong twice gives two windows | `feat(core): calculate exposure windows` |
| 1.6 | Match order lines as `confirmed`, `possible` or `not_affected`, with a reason | Every result explains itself | `feat(core): match affected order lines` |
| 1.7 | Overcharge amount by quantity | Examples A and H pass | `feat(core): calculate overcharge amounts` |
| 1.8 | Discounts | Examples B, C and I pass | `feat(core): handle discounts in refund amounts` |
| 1.9 | Tax, both included and added at checkout | Examples D and E pass | `feat(core): handle tax in refund amounts` |
| 1.10 | Removed items, earlier refunds and the maximum refund | Examples F and G pass | `feat(core): account for earlier refunds` |
| 1.11 | Suggest incidents from unusual changes | Thresholds come from settings | `feat(core): suggest incidents from unusual changes` |
| 1.12 | Property-based tests for the rules below | Each rule runs at least 1,000 cases | `test(core): add property-based tests` |

### Worked examples

Use these as tests. Amounts are in USD unless stated.

| | Charged | Intended | Qty | Other details | Owed to customer |
|---|---|---|---|---|---|
| A | 110.00 | 100.00 | 2 | None | **20.00** |
| B | 110.00 | 100.00 | 2 | 10% discount | **18.00** |
| C | 110.00 | 100.00 | 2 | Fixed 5.00 discount | **20.00** |
| D | 110.00 | 100.00 | 2 | 8% tax added at checkout | **21.60** |
| E | 110.00 | 100.00 | 2 | Tax included in prices | **20.00** |
| F | 110.00 | 100.00 | 2 | 1 unit already refunded | **10.00** |
| G | 110.00 | 100.00 | 2 | 5.00 refunded, not tied to an item | **15.00**, needs review |
| H | 10.00 | 100.00 | 1 | Undercharge. Merchant loss is 90.00 | **0.00** |
| I | 36.63 | 33.30 | 1 | 15% discount | **2.83** |

Why C is 20.00: the customer would have received the same 5.00 off at the correct price, so a fixed discount does not change the difference.

Rounding: 22.5 cents becomes 23 cents. In Japanese yen, which has no decimals, 1100 charged against 1000 intended is 100 owed.

### Rules that must always hold

- The amount owed is never negative.
- The amount owed never exceeds what can still be refunded.
- The order in which changes arrive does not affect the result.
- If the charged price equals the intended price, nothing is owed.
- Every confirmed order was placed while the wrong price was certainly live.

## M2: Store simulator

| Step | Build | Done when | Commit |
|---|---|---|---|
| 2.1 | Seeded random generator and product catalog in `packages/simulator` | The same seed gives the same catalog | `feat(simulator): generate repeatable catalogs` |
| 2.2 | Order generator with discounts, tax and several items | Orders are realistic and repeatable | `feat(simulator): generate orders` |
| 2.3 | Overcharge and undercharge scenarios | Each returns its changes, orders and correct answers | `feat(simulator): add price mistake scenarios` |
| 2.4 | Messy scenarios: missed, repeated and late changes | The answer key accounts for uncertainty | `feat(simulator): add unreliable event scenarios` |
| 2.5 | Accuracy report comparing the engine with the answer key | It reports missed orders, false matches and wrong amounts | `feat(simulator): add accuracy report` |
| 2.6 | `pnpm demo` command that shows an incident from start to finish | A new user understands the output without help | `feat: add command-line demo` |
| 2.7 | README with real demo output and measured results | Every number comes from a run you can repeat | `docs: show demo and accuracy results` |

The answer key must be written separately from `packages/core`. If the simulator uses the engine to work out the answers, the test proves nothing.

**Post on LinkedIn after 2.7.** Before starting M4, finish the 10 conversations in section 14 of the PRD.

## M3: Database and worker

- 3.1 `feat(db): add schema and migrations`
- 3.2 `feat(db): store price history and changes`
- 3.3 `feat(db): store incidents and affected orders`
- 3.4 `test(db): prove stores cannot see each other's data`
- 3.5 `feat(worker): add job queue with leases and retries`
- 3.6 `feat(worker): freeze plans at approval`
- 3.7 `feat(worker): run recovery actions once`
- 3.8 `feat(worker): send unclear results to review`
- 3.9 `test(worker): crash the worker at random during recovery`

## M4: Dashboard

- 4.1 `feat(web): set up app and sign-in`
- 4.2 `feat(web): list incidents`
- 4.3 `feat(web): show incident timeline`
- 4.4 `feat(web): confirm intended prices`
- 4.5 `feat(web): show affected orders with evidence`
- 4.6 `feat(web): review and approve recovery plans`
- 4.7 `feat(web): show recovery progress`
- 4.8 `feat(web): export report and CSV`
- 4.9 `test(web): cover the main flow end to end`

## M5: Shopify

First answer the open questions in section 16 of the PRD.

- 5.1 `feat(shopify): connect a development store`
- 5.2 `feat(shopify): save catalog snapshot`
- 5.3 `feat(shopify): receive and verify webhooks`
- 5.4 `feat(shopify): check catalog on a schedule`
- 5.5 `feat(shopify): read orders in the exposure window`
- 5.6 `feat(shopify): restore prices with conflict checks`
- 5.7 `feat(shopify): issue refunds with idempotency keys`
- 5.8 `test(shopify): run the full flow on a development store`

## M6: Agent demo and launch

- 6.1 `feat(examples): add Python store agent`
- 6.2 `feat(mcp): let agents read incidents and draft plans`
- 6.3 `test(mcp): prove agents cannot approve or refund`
- 6.4 `feat: add hosted demo with simulated data`
- 6.5 `docs: write setup guide and architecture overview`
- 6.6 `chore: release v1.0.0`
