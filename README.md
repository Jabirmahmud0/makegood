# Makegood

**When an AI agent makes a mistake in your store, find every customer it affected and put it right.**

Undoing a wrong price fixes the price. It doesn't fix the orders placed while the price was wrong. Makegood finds those orders, calculates what each customer is owed, and issues the refunds once a person approves.

> **Status:** planning. There is no working software yet. The first milestone is the core engine.

## How it will work

1. **Detect** the wrong change and how long it was live
2. **Trace** the orders placed during that time
3. **Calculate** the exact amount per customer
4. **Repair** after a person approves
5. **Report** who was affected and what was done

Plain, tested code decides who was affected and how much they are owed. AI does not.

## Plan

- [x] M0: Foundation
- [ ] M1: Core engine
- [ ] M2: Store simulator
- [ ] M3: Database and worker
- [ ] M4: Dashboard
- [ ] M5: Shopify
- [ ] M6: Agent demo and v1 launch

Read the [product requirements](docs/PRD.md) and the [step-by-step build plan](docs/BUILD_PLAN.md).

## Development

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

## Contributing

Contributions are welcome. Read the [contribution guide](CONTRIBUTING.md) before opening a pull request.

## License

Makegood is licensed under the [Apache-2.0 License](LICENSE).
