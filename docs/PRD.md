# Makegood: Product Requirements Document

| | |
|---|---|
| Status | Draft 1, for review |
| Date | 30 December 2026 |
| Owner | Jabir Mahmud |
| First release | v1: price mistakes on Shopify |

## 1. Summary

**When an AI agent makes a mistake in an online store, Makegood finds every customer it affected and helps the merchant put it right.**

Undoing the change is only half the job. If an agent sets the wrong price at 14:00 and someone fixes it at 16:00, the price is correct again, but everyone who ordered in those two hours is not. Someone has to find those orders, work out what each customer is owed, issue the refunds without paying anyone twice, and prove it was done.

Makegood does that work:

1. **Detect** the wrong change and the time it was live.
2. **Trace** the orders placed during that time.
3. **Calculate** the exact amount per customer.
4. **Repair** after a person approves: restore the price and refund the difference.
5. **Report** what happened, who was affected and what was done.

"Makegood" is a trade term for compensation given to a customer after a mistake.

## 2. Problem

### 2.1 The situation

Stores now let AI agents and apps change prices, discounts and inventory. These tools work in bulk, so one bad instruction can change hundreds of products in seconds. The same damage can come from a spreadsheet import, an app or a person.

### 2.2 What happens today

A merchant who finds a price mistake has to:

- work out which products changed, and what the old prices were
- guess when the mistake started and ended
- export orders and compare them by hand
- calculate each refund, including quantity, discounts and tax
- issue refunds one at a time and hope none is missed or paid twice

### 2.3 Evidence

- Shopify has no built-in way to roll back a bulk edit, app sync or AI edit, according to a [guide on undoing bulk edits](https://craftshift.com/undo-bulk-edit-shopify/).
- A December 2026 [Futurum analyst note](https://futurumgroup.com/insights/agent-recovery-vendors-will-compete-on-finding-who-a-bad-change-affected/) says Datadog, Harness, Eon and Rubrik can each reverse part of an agent's mistake, but none of the product documentation it reviewed lists the customers affected. It expects vendors to compete on this by the end of 2027.
- [LangChain's survey](https://www.langchain.com/state-of-agent-engineering?report=2027) names security and compliance as the most common blocker to running agents in production.

These points come from search summaries and must be checked against the originals before they are quoted publicly.

### 2.4 What is not proven yet

There is no evidence yet that merchants will pay for this, or how often it happens to small stores. Section 14 covers how to find out.

## 3. Users

| User | What they need |
|---|---|
| **Store owner or operations lead** (primary) | "Tell me who was affected and what I owe, then let me fix it in one place." |
| **Agency or freelancer running stores** | A clear incident report to show the client |
| **Developer building store agents** | A safety net they can connect to an agent they are shipping |

## 4. Goals and non-goals

### Goals for v1

- **G1.** Find every order affected by a wrong price change, with the evidence for each one.
- **G2.** Calculate the difference owed to the cent.
- **G3.** Never refund the same customer twice for one incident, even after a crash.
- **G4.** Take no action involving money without a person's approval.
- **G5.** Let anyone run a full demo locally, without a Shopify account.

### Non-goals for v1

- Stopping mistakes before they happen. Preview and approval gateways already do this.
- A general undo tool for databases or files.
- Mistakes in inventory, shipping, tax settings or product descriptions.
- Deciding what a merchant legally owes. Makegood shows options, and the merchant decides.
- Automatic refunds without approval.
- Billing, teams and a Shopify App Store listing.

## 5. Competition and position

| Group | Examples | What they do | What they leave open |
|---|---|---|---|
| Undo tools for agents | Lomberk, pgbrake, Undomino, Backstep, Revoco | Record and reverse an agent's changes, mostly in Postgres | Customers affected before the undo |
| Safe-write tools for Shopify | shopify-operations-mcp | Preview, approve and roll back bulk edits | Orders placed while the mistake was live |
| Agent action control | Undo (abhishek1913) | Policy checks, exactly-once actions and rollback | Tracing one bad change to the orders it affected |
| Enterprise recovery | Rubrik, Datadog, Harness, Eon | Restore systems and data | The list of affected customers, per Futurum |

This table is based on READMEs and search summaries read on 30 December 2026. It is not a full code review.

**Position:** *Undo tools fix the data. Makegood fixes what happened to the customers.*

"An undo button for AI agents" is already a crowded tagline and should not be used. Makegood works alongside those tools, because it can accept change records from any of them.

## 6. Core concepts

| Term | Meaning |
|---|---|
| **Change** | One price going from A to B, with a time and a source if known |
| **Price history** | Every price a product variant has had, and when |
| **Incident** | A group of wrong changes the merchant wants to repair |
| **Intended price** | The price that should have applied, confirmed by the merchant |
| **Exposure window** | The time a wrong price was live |
| **Affected line** | An order line sold at the wrong price |
| **Recovery plan** | The proposed action for each affected order |
| **Recovery action** | One approved step, such as a refund |

### 6.1 Two kinds of price mistake

| | Overcharge | Undercharge |
|---|---|---|
| Example | An agent adds 10% to sale items | An agent sets items 90% off |
| Who loses | The customer | The merchant |
| Default plan | Refund the difference | Honor the order |
| Other options | Store credit (later) | Mark for manual follow-up |

v1 never cancels an order and never charges a customer more. Rules on pricing errors differ by country, so those choices stay with the merchant, outside Makegood.

## 7. Main user flow

1. The merchant connects a store. Makegood saves a snapshot of all current prices.
2. An agent is told to end a sale, but raises 60 products 10% above their normal price.
3. Makegood records 60 price changes within one minute and flags them as unusual.
4. The merchant opens the incident and confirms the intended prices, prefilled from before the change.
5. Makegood shows: *"43 orders affected. Customers were overcharged $612.40 in total."*
6. The merchant opens any order to see why it was included.
7. The merchant approves the plan. Prices are restored first, so no new orders are affected. Refunds follow.
8. The merchant downloads the incident report.

The numbers above are illustrative.

## 8. Functional requirements

**P0** is required for v1. **P1** comes next if time allows.

### 8.1 Record changes

- **FR-1 (P0)** Save a price snapshot for every variant when a store connects.
- **FR-2 (P0)** Record a change when a product update webhook shows a different price.
- **FR-3 (P0)** Compare the full catalog with the price history on a schedule, because webhooks can be missed, repeated or out of order.
- **FR-4 (P0)** When the exact time of a change is unknown, store the earliest and latest possible times.
- **FR-5 (P1)** Accept change records from other tools through an API, including the agent name and session.

### 8.2 Find incidents

- **FR-6 (P0)** Let the merchant create an incident by selecting changes.
- **FR-7 (P0)** Suggest an incident when many prices change together or one price moves by a large percentage. Thresholds are configurable.
- **FR-8 (P0)** Prefill intended prices from the last price before the incident, and let the merchant edit them.
- **FR-9 (P0)** Never treat a suggestion as a confirmed mistake. A person confirms it.

### 8.3 Trace affected orders

- **FR-10 (P0)** Find order lines for the affected variants during the exposure window.
- **FR-11 (P0)** Mark each match as **confirmed** or **possible**, using the rules in section 9.
- **FR-12 (P0)** Show the evidence for each match: the price charged, the intended price and the window.
- **FR-13 (P0)** Exclude lines that were already refunded or removed, and reduce the amount for partial refunds.
- **FR-14 (P0)** Keep updating the list until the window closes and the grace period ends.

### 8.4 Plan and repair

- **FR-15 (P0)** Create a recovery plan with a default action for each order.
- **FR-16 (P0)** Let the merchant change or exclude any order before approving.
- **FR-17 (P0)** Freeze the plan at approval. If an order changes afterward, stop that order's action and ask again.
- **FR-18 (P0)** Restore a price only if it still equals the wrong price. If someone has changed it since, report a conflict.
- **FR-19 (P0)** Complete each refund at most once per incident.
- **FR-20 (P0)** Show progress per order: pending, done, failed or needs review.
- **FR-21 (P1)** Draft an apology email for the merchant to review and send.

### 8.5 Report

- **FR-22 (P0)** Produce an incident report with a timeline, totals and an action for every order.
- **FR-23 (P0)** Export affected orders as CSV.

### 8.6 Agents

- **FR-24 (P1)** Provide an MCP server that lets an agent read incidents and draft plans.
- **FR-25 (P1)** Give agents no tool that approves a plan or issues a refund.

### 8.7 Demo

- **FR-26 (P0)** Include a simulated store that runs locally and can create an incident with one command.

## 9. How matching works

This is the heart of the product. It is ordinary, tested code. **AI is never used to decide who was affected or how much they are owed.**

An order line is **confirmed** when all of these are true:

1. Its variant is part of the incident.
2. The order was placed while the wrong price was definitely live.
3. The price charged, before discounts, equals the wrong price.

It is **possible** when the variant and price match, but the time falls in:

- the uncertain edge of the window (FR-4), or
- the grace period after the fix, because a customer may have started checkout before the price was corrected.

Possible matches are never refunded unless the merchant includes them.

### 9.1 Calculating the amount

```
difference per unit = price charged - intended price
owed = difference per unit x quantity
       - the share already covered by discounts
       - amounts already refunded
```

- Money is stored as whole numbers in the smallest currency unit. Floating-point numbers are never used.
- Percentage discounts reduce the difference by the same percentage.
- Fixed-amount discounts do not change the difference, because the customer would have received the same amount off at the correct price.
- Removed items reduce the quantity. A refund that is not tied to an item is subtracted, and the order is marked for review.
- Tax on the difference is included when tax was charged.
- Rounding happens once per order line, and the rule is documented and tested.
- The refund can never exceed what remains refundable on the order.

### 9.2 Cases that must have tests

- One order with several affected products
- A price that was wrong twice, with different values
- An order placed at the exact start or end of a window
- A percentage discount, a fixed discount and free shipping
- Partial refunds and removed items
- A legitimate price change in the middle of an incident
- A variant that was deleted afterward
- Currencies with no decimal places
- Tax included in prices, and tax added at checkout

## 10. Architecture

```mermaid
flowchart LR
    S[Shopify store] -->|webhooks| I[Ingestion]
    R[Scheduled catalog check] --> I
    I --> DB[(Postgres)]
    DB --> E[Core engine]
    E --> DB
    W[Web app] --> DB
    M[Merchant] -->|confirms and approves| W
    DB --> Q[Worker]
    Q -->|restore prices, refund| S
    A[AI agent] -->|read and draft only| P[MCP server]
    P --> DB
```

### 10.1 Packages

| Path | Purpose |
|---|---|
| `packages/core` | Price history, matching and money. Pure functions with no network or database |
| `packages/simulator` | A fake store that produces repeatable orders and mistakes |
| `packages/db` | Schema, migrations and queries |
| `packages/shopify` | Shopify API client and webhook handling |
| `apps/worker` | Background jobs and recovery actions |
| `apps/web` | Merchant dashboard |
| `apps/mcp` | MCP server for agents (P1) |
| `examples/store-agent` | A Python agent that makes the demo mistakes |

### 10.2 Stack

| Area | Choice | Reason |
|---|---|---|
| Language | TypeScript, strict mode | One language across the engine, worker and web app |
| Web | Next.js, React, Tailwind CSS | Known stack, quick to build |
| Database | PostgreSQL with Drizzle | Transactions are essential when handling money |
| Jobs | A Postgres table with `SKIP LOCKED` | No extra service to run |
| Tests | Vitest, fast-check, Playwright | fast-check generates thousands of unusual cases |
| Example agent | Python | Shows that any agent can cause or report a change |

### 10.3 Main tables

| Table | Holds |
|---|---|
| `stores` | Connected stores and encrypted access tokens |
| `price_intervals` | Variant, price, valid from, valid to and time uncertainty |
| `changes` | Each detected change and its source |
| `incidents` | Status, intended prices and exposure windows |
| `affected_lines` | Order line, evidence, confidence and amount |
| `recovery_plans` | Frozen plan, approver and approval time |
| `recovery_actions` | One row per action, idempotency key and status |
| `audit_events` | Append-only record of every decision |

### 10.4 Paying each refund only once

1. Approval creates one `recovery_actions` row per order. A unique rule on incident, order and action type prevents duplicates.
2. The worker saves its intent **before** calling Shopify.
3. Every refund request carries the same idempotency key on every retry. Shopify's documentation says this key is required for refunds from API version 2026-04.
4. If the result is unknown after a crash or timeout, the worker checks the order's refunds before trying again.
5. If it still cannot tell, the action becomes **needs review**. It never guesses.

## 11. Security and privacy

| Risk | Protection |
|---|---|
| An agent approves its own plan | The MCP server has no approval tool. Approval needs a signed-in person |
| Fake webhooks | Verify Shopify's signature on every request |
| Leaked store tokens | Encrypt at rest, never log, request only the permissions needed |
| Customer data exposure | Store order IDs and amounts. Do not store names, emails or addresses in v1 |
| Text in orders or products that tries to instruct an AI | AI has no part in matching, amounts or actions |
| One store seeing another's data | Every query is limited to one store, with tests to prove it |
| A wrong plan pays out too much | Limit per plan, plus a second confirmation above that limit |

## 12. Quality targets

These are targets to measure, not claims to publish until they are proven.

| Target | How it is measured |
|---|---|
| 100% of affected orders found in simulated incidents, with no false confirmations | Compare results with the simulator's known answers |
| No duplicate refunds in 1,000 runs with random crashes | Fault-injection test |
| Amounts correct to the smallest currency unit | Property-based tests |
| 10,000 orders traced in under 10 seconds | Benchmark in CI |
| All pages usable by keyboard | Playwright and an accessibility check |

## 13. Build plan

The [build plan](BUILD_PLAN.md) breaks these milestones into single steps, with worked refund examples.

Each milestone ends with something that works. Each commit should be one meaningful change that passes its tests.

### M0: Foundation
*Done when a new clone installs, tests and builds with one command each.*
- Workspace, TypeScript, linting and formatting
- Test runner and continuous integration
- README, license and contribution guide

### M1: Core engine
*Done when the engine finds the right orders and amounts for every case in section 9.2.*
- Money type and rounding rules
- Price history intervals
- Exposure windows, including uncertain times
- Order matching and confidence
- Refund calculation with discounts, tax and earlier refunds
- Property-based tests

### M2: Store simulator
*Done when one command creates a store, an incident and a correct list of affected orders.*
- Repeatable catalog and order generator
- Overcharge and undercharge scenarios
- Answer key and accuracy report
- Command-line demo

**First public moment:** the command-line demo is enough for a first LinkedIn post.

### M3: Database and worker
*Done when a crash during recovery never causes a duplicate refund in the simulated store.*
- Schema and migrations
- Price history and incident storage
- Job queue with leases and retries
- Recovery actions, idempotency and crash tests

### M4: Dashboard
*Done when a person can go from incident to finished recovery in the browser.*
- Sign-in
- Incident list and timeline
- Affected orders with evidence
- Plan review, approval and progress
- Report and CSV export

### M5: Shopify
*Done when the full flow works on a development store with test orders.*
- Connect a store and take a snapshot
- Webhooks with signature checks
- Scheduled catalog check
- Order reading, price restore and refunds

### M6: Agent demo and v1 launch
*Done when a stranger can follow the README and run the demo.*
- Python store agent that makes the mistake
- MCP server with read and draft tools
- Hosted demo with simulated data
- Demo video, documentation and v1.0.0 release

### After v1
- Stripe: customers billed the wrong subscription price
- Wrong discount codes and inventory mistakes
- Change records from other agent tools
- Hosted version with teams and billing

## 14. Proving people want it

Run alongside M1 and M2, before spending time on the dashboard.

- Ask 10 store owners or agencies: *"When did a wrong price last go live in your store, and what did you do about it?"* Ask about real events, not whether they like the idea.
- Continue as planned if at least 3 describe a real incident that took manual work.
- If fewer do, talk to subscription businesses about billing mistakes and consider moving Stripe ahead of Shopify.
- After launch, look for 5 people outside your network who run the demo, and 1 who connects a real store.

## 15. Risks

| Risk | Response |
|---|---|
| Mistakes are too rare for a monthly subscription | Offer a one-time incident scan, or sell setup as a service |
| A larger vendor adds the same feature | Stay focused on small stores and open source |
| Shopify limits access to order data | Older orders need special permission. By default, apps can read about 60 days, which covers recent incidents |
| Webhooks miss changes | Scheduled checks, with uncertain times shown honestly |
| Refund rules are more complex than expected | Send unusual orders to manual review instead of guessing |
| The project grows too large | v1 covers prices on Shopify only |

## 16. Decisions to confirm

| Decision | Proposed answer |
|---|---|
| Name | Makegood. Free on npm and PyPI on 30 December 2026. A trademark check is still needed |
| License | Apache-2.0 |
| Repository | Public from the first commit |
| Grace period after a fix | 60 minutes by default, configurable |
| Unusual change threshold | 20 or more variants in 10 minutes, or one price moving by 30% or more |

### To verify before M5

- The exact Shopify permissions needed to read orders, change prices and issue refunds
- How Shopify calculates tax on refunds of a custom amount
- Whether a product update webhook shows which app made the change
- Limits on test orders in development stores
