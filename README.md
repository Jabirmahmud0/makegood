# Makegood

**When an AI agent makes a mistake in your store, find every customer it affected and put it right.**

Undoing a wrong price fixes the price. It doesn't fix the orders placed while the price was wrong. Makegood finds those orders, calculates what each customer is owed, and issues the refunds once a person approves.

> **Status:** core engine (`@makegood/core`) and local store simulator (`@makegood/simulator`) are working and verified. Next up: M3 (database and recovery worker).

## How it works

1. **Detect** the wrong change and how long it was live (even when webhooks are missed, repeated, or out of order)
2. **Trace** the orders placed during that time (`confirmed` vs. `possible`)
3. **Calculate** the exact amount per customer in integer minor units (discounts, tax, removed items, earlier refunds, and caps)
4. **Repair** after a person approves (restore prices first, then issue idempotent refunds)
5. **Report** what happened, who was affected, and what was done

Plain, deterministic, tested code decides who was affected and how much they are owed. AI does not.

## Try the demo locally

Requires Node.js 22+ and pnpm 10. No Shopify account or API keys needed.

```bash
pnpm install
pnpm demo
```

You can also explore other scenarios or custom seeds:

```bash
pnpm demo -- --scenario undercharge --orders 100
pnpm demo -- --scenario messy-overcharge --seed my-store-1
pnpm demo -- --help
```

### Real output (`pnpm demo`, seed `makegood-demo-2026`)

```text
==============================================================================
MAKEGOOD INCIDENT RECOVERY DEMO
When an AI agent sets wrong prices, Makegood traces every affected order,
calculates exact refunds with plain deterministic code, and waits for approval.
==============================================================================
Scenario : Messy overcharge incident with unreliable webhooks (messy-overcharge)
Seed     : makegood-demo-2026 (run again with the same seed for identical numbers)
Catalog  : 40 products, 97 variants (USD)
Timeline : Mistake 2026-12-30T14:00:00Z -> Fixed 2026-12-30T16:00:00Z (+60m grace period)

1. DETECT UNUSUAL CHANGES
------------------------------------------------------------------------------
Affected variants   : 40 of 97
Change events seen  : 126
Webhook reliability : 52 exact webhooks, 28 missed (recovered by scheduled check), 34 duplicates, 57 out-of-order
Suggested incidents : 2 flagged (status: "suggested" — requires human confirmation)
  [1] bulk_price_change: 28 variants changed price within 600000 ms (threshold: 20).
  [2] bulk_price_change: 24 variants changed price within 600000 ms (threshold: 20).

2. TRACE AFFECTED ORDERS
------------------------------------------------------------------------------
Orders scanned          : 300
Confirmed affected      : 52 orders (71 lines) — wrong price was certainly live
Possible (needs opt-in) : 8 orders (22 lines) — uncertain check edge or grace period
Not affected            : 240 orders

3. CALCULATE EXACT AMOUNTS (INTEGER MINOR UNITS, NO AI)
------------------------------------------------------------------------------
Confirmed refund total  : $1,664.92 across 52 confirmed orders
If possible included    : +$588.54 ($2,253.46 total)
Flagged for review      : 2 orders (earlier refund not tied to a specific item)

Sample affected orders (evidence):
  Order ID   Placed (UTC)          Confidence  Amount       Evidence / Notes
  ord_00111  2026-12-30T14:04:39Z  confirmed   $62.99       wrong price certainly live; % discount; checkout tax
  ord_00163  2026-12-30T15:22:00Z  confirmed   $0.00        wrong price certainly live; checkout tax; unallocated earlier refund -> REVIEW
  ord_00114  2026-12-30T14:09:43Z  confirmed   $18.77       wrong price certainly live; checkout tax
  ord_00115  2026-12-30T14:09:52Z  possible    $60.55       uncertain change edge (excluded by default)
  ord_00195  2026-12-30T16:03:27Z  possible    $21.24       post-fix grace period (excluded by default); % discount

4. PROPOSED RECOVERY PLAN (HUMAN APPROVAL REQUIRED)
------------------------------------------------------------------------------
- Restore 40 prices first (with conflict checks so newer manual edits are never overwritten).
- Queue 52 confirmed refunds totaling $1,664.92 (each with a unique idempotency key).
- Hold 8 possible orders excluded unless the merchant explicitly includes them.
- Require manual review on 2 orders with unallocated earlier refunds.
Status: DRAFT ONLY — no refunds or price changes run without a person's approval.

5. INDEPENDENT VERIFICATION (CORE ENGINE VS. SIMULATOR ANSWER KEY)
------------------------------------------------------------------------------
This incident (300 orders) : EXACT MATCH | Recall 100.00% | Precision 100.00% | Amount accuracy 100.00%
Discrepancies           : 0 missed orders, 0 false matches, 0 false confirmations, 0 wrong amounts
5-scenario benchmark    : PASS across 1500 orders (clean/messy overcharge, clean/messy undercharge, messy JPY) — 0 missed, 0 false matches, 0 false confirmations, 0 wrong amounts
==============================================================================
```

## Measured accuracy results

The simulator's catalog, order generator, and ground-truth answer key are implemented independently of `packages/core` (with zero imports from the engine) so grading `@makegood/core` against simulated incidents tests the engine against an independent oracle.

Every number below is repeatable by running `pnpm demo` and `pnpm test`:

| Scenario | Seed | Currency | Orders | Confirmed | Possible | Confirmed owed | Merchant loss | Missed | False matches | False confirmations | Wrong amounts |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Clean overcharge (+10%) | `benchmark-overcharge-usd` | USD | 300 | 53 | 1 | $1,701.10 | $0.00 | 0 | 0 | 0 | 0 |
| Clean undercharge (-90%) | `benchmark-undercharge-usd` | USD | 300 | 55 | 3 | $0.00 | $18,080.52 | 0 | 0 | 0 | 0 |
| Messy overcharge (+10%, unreliable webhooks) | `benchmark-messy-overcharge` | USD | 350 | 56 | 7 | $1,256.08 | $0.00 | 0 | 0 | 0 | 0 |
| Messy undercharge (-90%, unreliable webhooks) | `benchmark-messy-undercharge` | USD | 300 | 59 | 7 | $0.00 | $23,297.63 | 0 | 0 | 0 | 0 |
| Messy overcharge (+10%, tax included) | `benchmark-messy-jpy` | JPY | 250 | 60 | 5 | JPY 239,097 | JPY 0 | 0 | 0 | 0 | 0 |
| **Total (5 scenarios)** | — | — | **1,500** | **283** | **23** | — | — | **0** | **0** | **0** | **0** |

In addition, `pnpm test` runs **16 test files (126 tests)** including **6,000+ `fast-check` property-based test cases** (1,000 cases per core rule) proving that refunds are never negative, never exceed what remains refundable, never depend on webhook arrival order, owe nothing when charged equals intended, and never mark an order `confirmed` unless the wrong price was certainly live.

## Plan

- [x] M0: Foundation
- [x] M1: Core engine
- [x] M2: Store simulator
- [ ] M3: Database and worker
- [ ] M4: Dashboard
- [ ] M5: Shopify
- [ ] M6: Agent demo and v1 launch

Read the [product requirements](docs/PRD.md) and the [step-by-step build plan](docs/BUILD_PLAN.md).

## Development

```bash
pnpm install
pnpm demo
pnpm lint
pnpm typecheck
pnpm test
```

## Contributing

Contributions are welcome. Read the [contribution guide](CONTRIBUTING.md) before opening a pull request.

## License

Makegood is licensed under the [Apache-2.0 License](LICENSE).
