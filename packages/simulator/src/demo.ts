import {
  createMoney,
  suggestIncidents,
  type IncidentSuggestion,
  type ObservedPriceChange,
} from "@makegood/core";
import {
  compareEngineOutcomeToAnswerKey,
  evaluateScenarioSuite,
  runCoreEngineOnScenario,
  type AccuracyReport,
  type AccuracySuiteReport,
  type EngineOrderOutcome,
  type EngineScenarioOutcome,
} from "./accuracy-report.js";
import { type SimulatedMoney } from "./catalog.js";
import {
  createMessyScenario,
  type MessyDeliveryStats,
  type MessyScenario,
} from "./messy-scenarios.js";
import { type SimulatedOrder } from "./orders.js";
import { type RandomSeed } from "./random.js";
import {
  createOverchargeScenario,
  createUnderchargeScenario,
  type SimulatedScenario,
} from "./scenarios.js";

export type DemoScenarioPreset =
  "messy-overcharge" | "overcharge" | "undercharge" | "messy-undercharge";

export interface DemoOptions {
  readonly seed?: RandomSeed;
  readonly preset?: DemoScenarioPreset;
  readonly orderCount?: number;
  readonly affectedVariantCount?: number;
}

export interface DemoSampleOrder {
  readonly orderId: string;
  readonly placedAtIso: string;
  readonly confidence: "confirmed" | "possible";
  readonly affectedLineCount: number;
  readonly totalPaid: SimulatedMoney;
  readonly refundAmount: SimulatedMoney;
  readonly merchantLoss: SimulatedMoney;
  readonly needsReview: boolean;
  readonly note: string;
}

export interface DemoRunResult {
  readonly preset: DemoScenarioPreset;
  readonly seed: RandomSeed;
  readonly scenario: SimulatedScenario;
  readonly deliveryStats: MessyDeliveryStats | null;
  readonly suggestions: readonly IncidentSuggestion[];
  readonly engineOutcome: EngineScenarioOutcome;
  readonly accuracyReport: AccuracyReport;
  readonly verificationSuite: AccuracySuiteReport;
  readonly sampleOrders: readonly DemoSampleOrder[];
}

export type ParsedDemoCliArgs =
  | { readonly help: true }
  | {
      readonly help: false;
      readonly options: DemoOptions;
    };

export const DEFAULT_DEMO_SEED = "makegood-demo-2026";
export const DEFAULT_DEMO_PRESET: DemoScenarioPreset = "messy-overcharge";
export const DEFAULT_DEMO_ORDER_COUNT = 300;
export const DEFAULT_DEMO_AFFECTED_VARIANTS = 40;

const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND"]);
const VALID_PRESETS: readonly DemoScenarioPreset[] = [
  "messy-overcharge",
  "overcharge",
  "undercharge",
  "messy-undercharge",
];

function addThousandsSeparators(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Formats integer minor-unit money for human display without floating-point division.
 */
export function formatSimulatedMoney(money: SimulatedMoney): string {
  const isNegative = money.amount < 0;
  const absAmount = Math.abs(money.amount);
  const sign = isNegative ? "-" : "";

  if (ZERO_DECIMAL_CURRENCIES.has(money.currency)) {
    const formatted = addThousandsSeparators(String(absAmount));
    if (money.currency === "JPY") {
      return `${sign}JPY ${formatted}`;
    }
    return `${sign}${money.currency} ${formatted}`;
  }

  const major = Math.floor(absAmount / 100);
  const minor = String(absAmount % 100).padStart(2, "0");
  const majorFormatted = addThousandsSeparators(String(major));

  if (money.currency === "USD") {
    return `${sign}$${majorFormatted}.${minor}`;
  }
  return `${sign}${money.currency} ${majorFormatted}.${minor}`;
}

function formatBasisPointsPercent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100).padStart(2, "0");
  return `${String(whole)}.${frac}%`;
}

function formatUtcTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

function isMessyScenario(scenario: SimulatedScenario): scenario is MessyScenario {
  return "deliveryStats" in scenario;
}

function buildScenarioForPreset(
  preset: DemoScenarioPreset,
  seed: RandomSeed,
  orderCount: number,
  affectedVariantCount: number,
): SimulatedScenario {
  const shared = {
    seed,
    productCount: 40,
    affectedVariantCount,
    orderCount,
  };

  if (preset === "overcharge") {
    return createOverchargeScenario(shared);
  }
  if (preset === "undercharge") {
    return createUnderchargeScenario(shared);
  }
  if (preset === "messy-undercharge") {
    return createMessyScenario({ ...shared, kind: "undercharge" });
  }
  return createMessyScenario({ ...shared, kind: "overcharge" });
}

function buildSampleOrders(
  scenario: SimulatedScenario,
  outcome: EngineScenarioOutcome,
): readonly DemoSampleOrder[] {
  const orderById = new Map<string, SimulatedOrder>(scenario.orders.map((o) => [o.orderId, o]));

  const describeOrder = (matched: EngineOrderOutcome): DemoSampleOrder | null => {
    const raw = orderById.get(matched.orderId);
    if (raw === undefined) {
      return null;
    }

    const notes: string[] = [];
    if (matched.highestConfidence === "confirmed") {
      notes.push("wrong price certainly live");
    } else if (raw.placedAtMs >= scenario.mistakeFixedAtMs) {
      notes.push("post-fix grace period (excluded by default)");
    } else {
      notes.push("uncertain change edge (excluded by default)");
    }

    const hasPctDiscount = raw.lines.some((l) => l.discounts.some((d) => d.type === "percentage"));
    const hasFixedDiscount = raw.lines.some((l) =>
      l.discounts.some((d) => d.type === "fixed_amount"),
    );
    const hasAddedTax = raw.lines.some(
      (l) => l.tax.mode === "added_at_checkout" && l.lineTaxAmount.amount > 0,
    );
    if (hasPctDiscount) {
      notes.push("% discount");
    }
    if (hasFixedDiscount) {
      notes.push("fixed discount");
    }
    if (hasAddedTax) {
      notes.push("checkout tax");
    }
    if (matched.needsReview) {
      notes.push("unallocated earlier refund -> REVIEW");
    }
    if (matched.wasCappedByMaxRefundable) {
      notes.push("capped at max refundable");
    }

    return {
      orderId: matched.orderId,
      placedAtIso: formatUtcTimestamp(raw.placedAtMs),
      confidence: matched.highestConfidence,
      affectedLineCount: matched.affectedLineIds.length,
      totalPaid: raw.totalPaid,
      refundAmount:
        matched.highestConfidence === "confirmed"
          ? matched.confirmedOwedToCustomer
          : matched.totalOwedIfAllIncluded,
      merchantLoss: matched.totalMerchantLoss,
      needsReview: matched.needsReview,
      note: notes.join("; "),
    };
  };

  // Pick a diverse set of up to 5 representative orders:
  // standard confirmed, confirmed needing review, confirmed with discount/tax, and possible matches.
  const pickedIds = new Set<string>();
  const picked: EngineOrderOutcome[] = [];

  const pickFirst = (predicate: (o: EngineOrderOutcome) => boolean): void => {
    const found = outcome.matchedOrders.find((o) => !pickedIds.has(o.orderId) && predicate(o));
    if (found !== undefined) {
      pickedIds.add(found.orderId);
      picked.push(found);
    }
  };

  pickFirst((o) => o.highestConfidence === "confirmed" && !o.needsReview);
  pickFirst((o) => o.highestConfidence === "confirmed" && o.needsReview);
  pickFirst((o) => o.highestConfidence === "confirmed" && o.affectedLineIds.length > 1);
  pickFirst((o) => {
    const raw = orderById.get(o.orderId);
    return (
      o.highestConfidence === "possible" &&
      raw !== undefined &&
      raw.placedAtMs < scenario.mistakeFixedAtMs
    );
  });
  pickFirst((o) => {
    const raw = orderById.get(o.orderId);
    return (
      o.highestConfidence === "possible" &&
      raw !== undefined &&
      raw.placedAtMs >= scenario.mistakeFixedAtMs
    );
  });

  for (const order of outcome.matchedOrders) {
    if (picked.length >= 5) {
      break;
    }
    if (!pickedIds.has(order.orderId)) {
      pickedIds.add(order.orderId);
      picked.push(order);
    }
  }

  return picked.map(describeOrder).filter((entry): entry is DemoSampleOrder => entry !== null);
}

/**
 * Runs a complete simulated incident through the @makegood/core engine and
 * verifies its results against the simulator's independent answer key.
 */
export function runIncidentDemo(options: DemoOptions = {}): DemoRunResult {
  const seed = options.seed ?? DEFAULT_DEMO_SEED;
  const preset = options.preset ?? DEFAULT_DEMO_PRESET;
  const orderCount = options.orderCount ?? DEFAULT_DEMO_ORDER_COUNT;
  const affectedVariantCount = options.affectedVariantCount ?? DEFAULT_DEMO_AFFECTED_VARIANTS;

  const scenario = buildScenarioForPreset(preset, seed, orderCount, affectedVariantCount);

  // Feed observed changes into FR-7 incident suggestion (only actual price transitions).
  const observedChanges: ObservedPriceChange[] = scenario.changes
    .filter((c) => c.previousPrice.amount !== c.newPrice.amount)
    .map((c) => ({
      id: c.id,
      variantId: c.variantId,
      previousPrice: createMoney(c.previousPrice.amount, c.previousPrice.currency),
      newPrice: createMoney(c.newPrice.amount, c.newPrice.currency),
      changedAtMs: c.changedAtMs ?? c.latestChangedAtMs ?? scenario.mistakeStartedAtMs,
      source: c.source,
    }));

  const suggestions = suggestIncidents(observedChanges);
  const engineOutcome = runCoreEngineOnScenario(scenario);
  const accuracyReport = compareEngineOutcomeToAnswerKey(
    scenario,
    scenario.answerKey,
    engineOutcome,
  );

  const verificationSuite = evaluateScenarioSuite([
    createOverchargeScenario({
      seed: "benchmark-overcharge-usd",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    }),
    createUnderchargeScenario({
      seed: "benchmark-undercharge-usd",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    }),
    createMessyScenario({
      seed: "benchmark-messy-overcharge",
      kind: "overcharge",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 350,
    }),
    createMessyScenario({
      seed: "benchmark-messy-undercharge",
      kind: "undercharge",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    }),
    createMessyScenario({
      seed: "benchmark-messy-jpy",
      kind: "overcharge",
      currency: "JPY",
      productCount: 25,
      affectedVariantCount: 20,
      orderCount: 250,
      taxMode: "included_in_price",
    }),
  ]);

  return {
    preset,
    seed,
    scenario,
    deliveryStats: isMessyScenario(scenario) ? scenario.deliveryStats : null,
    suggestions,
    engineOutcome,
    accuracyReport,
    verificationSuite,
    sampleOrders: buildSampleOrders(scenario, engineOutcome),
  };
}

/**
 * Formats a demo run into a clear, self-explanatory report that a new user can
 * understand without external documentation.
 */
export function formatIncidentDemoReport(result: DemoRunResult): string {
  const { scenario, deliveryStats, suggestions, engineOutcome, accuracyReport, verificationSuite } =
    result;
  const { summary } = engineOutcome;
  const unaffectedOrders = summary.totalOrders - summary.affectedOrderCount;
  const additionalIfPossibleIncluded: SimulatedMoney = {
    amount: Math.max(0, summary.totalOwedIfAllIncluded.amount - summary.totalConfirmedOwed.amount),
    currency: scenario.currency,
  };

  const lines: string[] = [];
  const hr = "=".repeat(78);
  const subHr = "-".repeat(78);

  lines.push(hr);
  lines.push("MAKEGOOD INCIDENT RECOVERY DEMO");
  lines.push("When an AI agent sets wrong prices, Makegood traces every affected order,");
  lines.push("calculates exact refunds with plain deterministic code, and waits for approval.");
  lines.push(hr);
  lines.push(`Scenario : ${scenario.name} (${result.preset})`);
  lines.push(
    `Seed     : ${String(result.seed)} (run again with the same seed for identical numbers)`,
  );
  lines.push(
    `Catalog  : ${String(scenario.catalog.products.length)} products, ${String(scenario.catalog.variants.length)} variants (${scenario.currency})`,
  );
  lines.push(
    `Timeline : Mistake ${formatUtcTimestamp(scenario.mistakeStartedAtMs)} -> Fixed ${formatUtcTimestamp(scenario.mistakeFixedAtMs)} (+${String(scenario.gracePeriodMs / 60_000)}m grace period)`,
  );
  lines.push("");

  // Step 1: Detect
  lines.push("1. DETECT UNUSUAL CHANGES");
  lines.push(subHr);
  lines.push(
    `Affected variants   : ${String(scenario.affectedVariantIds.length)} of ${String(scenario.catalog.variants.length)}`,
  );
  lines.push(`Change events seen  : ${String(scenario.changes.length)}`);
  if (deliveryStats !== null) {
    lines.push(
      `Webhook reliability : ${String(deliveryStats.exactWebhooksDelivered)} exact webhooks, ${String(deliveryStats.missedStartWebhooks + deliveryStats.missedFixWebhooks)} missed (recovered by scheduled check), ${String(deliveryStats.repeatedDeliveries)} duplicates, ${String(deliveryStats.outOfOrderDeliveries)} out-of-order`,
    );
  }
  lines.push(
    `Suggested incidents : ${String(suggestions.length)} flagged (status: "suggested" — requires human confirmation)`,
  );
  for (let i = 0; i < suggestions.length; i += 1) {
    const s = suggestions[i];
    if (s !== undefined) {
      lines.push(`  [${String(i + 1)}] ${s.triggers.join(" + ")}: ${s.reason}`);
    }
  }
  lines.push("");

  // Step 2: Trace
  lines.push("2. TRACE AFFECTED ORDERS");
  lines.push(subHr);
  lines.push(`Orders scanned          : ${String(summary.totalOrders)}`);
  lines.push(
    `Confirmed affected      : ${String(summary.confirmedOrderCount)} orders (${String(summary.confirmedLineCount)} lines) — wrong price was certainly live`,
  );
  lines.push(
    `Possible (needs opt-in) : ${String(summary.possibleOnlyOrderCount)} orders (${String(summary.possibleLineCount)} lines) — uncertain check edge or grace period`,
  );
  lines.push(`Not affected            : ${String(unaffectedOrders)} orders`);
  lines.push("");

  // Step 3: Calculate
  lines.push("3. CALCULATE EXACT AMOUNTS (INTEGER MINOR UNITS, NO AI)");
  lines.push(subHr);
  if (scenario.kind === "overcharge") {
    lines.push(
      `Confirmed refund total  : ${formatSimulatedMoney(summary.totalConfirmedOwed)} across ${String(summary.confirmedOrderCount)} confirmed orders`,
    );
    lines.push(
      `If possible included    : +${formatSimulatedMoney(additionalIfPossibleIncluded)} (${formatSimulatedMoney(summary.totalOwedIfAllIncluded)} total)`,
    );
  } else {
    lines.push(
      `Owed to customers       : ${formatSimulatedMoney(summary.totalConfirmedOwed)} (Makegood never bills customers extra on undercharges)`,
    );
    lines.push(
      `Merchant revenue loss   : ${formatSimulatedMoney(summary.totalMerchantLoss)} across ${String(summary.affectedOrderCount)} affected orders`,
    );
  }
  lines.push(
    `Flagged for review      : ${String(summary.ordersNeedingReviewCount)} orders (earlier refund not tied to a specific item)`,
  );
  lines.push("");

  if (result.sampleOrders.length > 0) {
    lines.push("Sample affected orders (evidence):");
    lines.push("  Order ID   Placed (UTC)          Confidence  Amount       Evidence / Notes");
    for (const sample of result.sampleOrders) {
      const displayMoney =
        scenario.kind === "overcharge"
          ? formatSimulatedMoney(sample.refundAmount)
          : `loss ${formatSimulatedMoney(sample.merchantLoss)}`;
      lines.push(
        `  ${sample.orderId.padEnd(10)} ${sample.placedAtIso.padEnd(21)} ${sample.confidence.padEnd(11)} ${displayMoney.padEnd(12)} ${sample.note}`,
      );
    }
    lines.push("");
  }

  // Step 4: Repair Plan
  lines.push("4. PROPOSED RECOVERY PLAN (HUMAN APPROVAL REQUIRED)");
  lines.push(subHr);
  if (scenario.kind === "overcharge") {
    lines.push(
      `- Restore ${String(scenario.affectedVariantIds.length)} prices first (with conflict checks so newer manual edits are never overwritten).`,
    );
    lines.push(
      `- Queue ${String(summary.confirmedOrderCount)} confirmed refunds totaling ${formatSimulatedMoney(summary.totalConfirmedOwed)} (each with a unique idempotency key).`,
    );
    lines.push(
      `- Hold ${String(summary.possibleOnlyOrderCount)} possible orders excluded unless the merchant explicitly includes them.`,
    );
    if (summary.ordersNeedingReviewCount > 0) {
      lines.push(
        `- Require manual review on ${String(summary.ordersNeedingReviewCount)} orders with unallocated earlier refunds.`,
      );
    }
  } else {
    lines.push(
      `- Restore ${String(scenario.affectedVariantIds.length)} prices first so no further orders sell below cost.`,
    );
    lines.push(
      `- Default plan: honor all ${String(summary.affectedOrderCount)} undercharged orders ($0.00 customer refunds; ${formatSimulatedMoney(summary.totalMerchantLoss)} logged as merchant loss).`,
    );
  }
  lines.push("Status: DRAFT ONLY — no refunds or price changes run without a person's approval.");
  lines.push("");

  // Step 5: Independent Verification
  lines.push("5. INDEPENDENT VERIFICATION (CORE ENGINE VS. SIMULATOR ANSWER KEY)");
  lines.push(subHr);
  lines.push(
    `This incident (${String(accuracyReport.metrics.totalOrders)} orders) : ${accuracyReport.isExactMatch ? "EXACT MATCH" : "MISMATCH"} | Recall ${formatBasisPointsPercent(accuracyReport.metrics.recallBasisPoints)} | Precision ${formatBasisPointsPercent(accuracyReport.metrics.precisionBasisPoints)} | Amount accuracy ${formatBasisPointsPercent(accuracyReport.metrics.amountAccuracyBasisPoints)}`,
  );
  lines.push(
    `Discrepancies           : ${String(accuracyReport.missedOrders.length)} missed orders, ${String(accuracyReport.falseMatchedOrders.length)} false matches, ${String(accuracyReport.falseConfirmations.length)} false confirmations, ${String(accuracyReport.wrongAmounts.length)} wrong amounts`,
  );
  lines.push(
    `5-scenario benchmark    : ${verificationSuite.allExactMatches ? "PASS" : "FAIL"} across ${String(verificationSuite.totalOrdersEvaluated)} orders (clean/messy overcharge, clean/messy undercharge, messy JPY) — ${String(verificationSuite.totalMissedOrders)} missed, ${String(verificationSuite.totalFalseMatchedOrders)} false matches, ${String(verificationSuite.totalFalseConfirmations)} false confirmations, ${String(verificationSuite.totalWrongAmounts)} wrong amounts`,
  );
  lines.push(hr);

  return lines.join("\n");
}

export function formatDemoHelp(): string {
  return [
    "Usage: pnpm demo [options]",
    "",
    "Options:",
    `  --scenario <name>   One of: ${VALID_PRESETS.join(", ")} (default: ${DEFAULT_DEMO_PRESET})`,
    `  --seed <value>      Seed for repeatable catalog and orders (default: ${DEFAULT_DEMO_SEED})`,
    `  --orders <count>    Number of orders to simulate (default: ${String(DEFAULT_DEMO_ORDER_COUNT)})`,
    "  --help, -h          Show this help message",
  ].join("\n");
}

/**
 * Parses command-line arguments for `pnpm demo`.
 */
export function parseDemoCliArgs(argv: readonly string[]): ParsedDemoCliArgs {
  let seed: RandomSeed | undefined;
  let preset: DemoScenarioPreset | undefined;
  let orderCount: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") {
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }

    if (arg === "--seed") {
      const value = argv[i + 1];
      if (value === undefined || value.trim().length === 0) {
        throw new RangeError("--seed requires a non-empty value");
      }
      seed = value;
      i += 1;
      continue;
    }

    if (arg === "--scenario") {
      const value = argv[i + 1];
      if (value === undefined || !(VALID_PRESETS as readonly string[]).includes(value)) {
        throw new RangeError(`--scenario must be one of: ${VALID_PRESETS.join(", ")}`);
      }
      preset = value as DemoScenarioPreset;
      i += 1;
      continue;
    }

    if (arg === "--orders") {
      const value = argv[i + 1];
      const parsed = value !== undefined ? Number(value) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new RangeError("--orders must be a positive integer");
      }
      orderCount = parsed;
      i += 1;
      continue;
    }

    throw new RangeError(`Unknown option "${arg}". Run with --help for usage.`);
  }

  return {
    help: false,
    options: {
      ...(seed !== undefined ? { seed } : {}),
      ...(preset !== undefined ? { preset } : {}),
      ...(orderCount !== undefined ? { orderCount } : {}),
    },
  };
}
