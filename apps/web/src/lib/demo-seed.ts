import {
  buildPriceHistory,
  calculateExposureWindows,
  calculateOrderRefund,
  createBasisPoints,
  createMoney,
  matchOrderLines,
  type ExposureWindow,
  type LineDiscount,
  type LineRefundInput,
  type LineTax,
  type MatchEvidence,
  type Money,
  type OrderLineInput,
  type OrderLineMatchResult,
  type PriceChange,
  type PriceSnapshot,
} from "@makegood/core";
import {
  createIncident,
  createStore,
  getStoreById,
  listIncidentsForStore,
  recordPriceChanges,
  replaceAffectedLinesForIncident,
  saveCatalogSnapshot,
  type MakegoodDb,
  type StoreAffectedLineInput,
} from "@makegood/db";
import {
  createMessyScenario,
  createOverchargeScenario,
  createUnderchargeScenario,
  type SimulatedDiscount,
  type SimulatedMoney,
  type SimulatedOrder,
  type SimulatedOrderLine,
  type SimulatedPriceChange,
  type SimulatedScenario,
} from "@makegood/simulator";

const SEEDED_STORES_SYMBOL = Symbol.for("makegood.seededDemoStores");

interface GlobalWithSeededStores {
  [SEEDED_STORES_SYMBOL]?: Set<string>;
}

function toCorePriceChange(change: SimulatedPriceChange): PriceChange {
  if (change.changedAtMs !== undefined) {
    return {
      id: change.id,
      variantId: change.variantId,
      newPrice: createMoney(change.newPrice.amount, change.newPrice.currency),
      changedAtMs: change.changedAtMs,
      source: change.source,
    };
  }
  return {
    id: change.id,
    variantId: change.variantId,
    newPrice: createMoney(change.newPrice.amount, change.newPrice.currency),
    earliestChangedAtMs: change.earliestChangedAtMs ?? 0,
    latestChangedAtMs: change.latestChangedAtMs ?? 0,
    source: change.source,
  };
}

function toCoreDiscount(discount: SimulatedDiscount): LineDiscount {
  if (discount.type === "percentage") {
    return { type: "percentage", basisPoints: createBasisPoints(discount.basisPoints) };
  }
  if (discount.type === "fixed_amount") {
    return {
      type: "fixed_amount",
      amount: createMoney(discount.amount.amount, discount.amount.currency),
    };
  }
  return { type: "free_shipping" };
}

function toCoreTax(line: SimulatedOrderLine): LineTax {
  if (line.tax.mode === "added_at_checkout") {
    return {
      mode: "added_at_checkout",
      rateBasisPoints: createBasisPoints(line.tax.rateBasisPoints),
    };
  }
  return {
    mode: "included_in_price",
    rateBasisPoints: createBasisPoints(line.tax.rateBasisPoints),
  };
}

function toCoreLineRefundInput(
  line: SimulatedOrderLine,
  intendedPrice: SimulatedMoney,
): LineRefundInput {
  return {
    unitPriceCharged: createMoney(line.unitPriceCharged.amount, line.unitPriceCharged.currency),
    intendedUnitPrice: createMoney(intendedPrice.amount, intendedPrice.currency),
    quantity: line.quantity,
    removedQuantity: line.removedQuantity,
    refundedQuantity: line.refundedQuantity,
    discounts: line.discounts.map(toCoreDiscount),
    tax: toCoreTax(line),
    earlierLineRefundAmount: createMoney(
      line.earlierLineRefundAmount.amount,
      line.earlierLineRefundAmount.currency,
    ),
  };
}

function traceScenarioToDbInputs(
  scenario: SimulatedScenario,
  idPrefix: string,
): {
  readonly intendedPrices: Readonly<Record<string, Money>>;
  readonly exposureWindows: readonly ExposureWindow[];
  readonly affectedLines: readonly StoreAffectedLineInput[];
} {
  const changesByVariant = new Map<string, PriceChange[]>();
  for (const change of scenario.changes) {
    const coreChange = toCorePriceChange(change);
    const list = changesByVariant.get(change.variantId);
    if (list !== undefined) {
      list.push(coreChange);
    } else {
      changesByVariant.set(change.variantId, [coreChange]);
    }
  }

  const intendedPrices: Record<string, Money> = {};
  const exposureWindows: ExposureWindow[] = [];

  for (const snap of scenario.snapshot) {
    const intended = scenario.intendedPrices[snap.variantId];
    if (intended === undefined) {
      continue;
    }
    const intendedMoney = createMoney(intended.amount, intended.currency);
    intendedPrices[snap.variantId] = intendedMoney;

    const coreSnapshot: PriceSnapshot = {
      variantId: snap.variantId,
      price: createMoney(snap.price.amount, snap.price.currency),
      capturedAtMs: snap.capturedAtMs,
    };
    const intervals = buildPriceHistory(coreSnapshot, changesByVariant.get(snap.variantId) ?? []);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: intendedMoney,
      gracePeriodMs: scenario.gracePeriodMs,
    });
    for (const win of windows) {
      exposureWindows.push(win);
    }
  }

  const orderLineInputs: OrderLineInput[] = [];
  const lineLookup = new Map<string, { order: SimulatedOrder; line: SimulatedOrderLine }>();

  for (const order of scenario.orders) {
    for (const line of order.lines) {
      lineLookup.set(line.orderLineId, { order, line });
      orderLineInputs.push({
        orderId: order.orderId,
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        placedAtMs: order.placedAtMs,
        unitPriceCharged: createMoney(line.unitPriceCharged.amount, line.unitPriceCharged.currency),
      });
    }
  }

  const matchedLines = matchOrderLines(orderLineInputs, exposureWindows);

  type AffectedMatch = OrderLineMatchResult & {
    readonly confidence: "confirmed" | "possible";
    readonly evidence: MatchEvidence;
  };

  const matchedByOrder = new Map<string, AffectedMatch[]>();
  for (const match of matchedLines) {
    if (match.confidence === "not_affected" || match.evidence === null) {
      continue;
    }
    const affectedMatch: AffectedMatch = {
      ...match,
      confidence: match.confidence,
      evidence: match.evidence,
    };
    const list = matchedByOrder.get(match.orderId);
    if (list !== undefined) {
      list.push(affectedMatch);
    } else {
      matchedByOrder.set(match.orderId, [affectedMatch]);
    }
  }

  const affectedLineInputs: StoreAffectedLineInput[] = [];
  for (const orderMatches of matchedByOrder.values()) {
    const first = orderMatches[0];
    if (first === undefined) {
      continue;
    }
    const firstLookup = lineLookup.get(first.orderLineId);
    if (firstLookup === undefined) {
      continue;
    }
    const { order } = firstLookup;

    const lineRefundInputs: LineRefundInput[] = [];
    const resolvedMatches: {
      match: AffectedMatch;
      line: SimulatedOrderLine;
      intended: SimulatedMoney;
    }[] = [];

    for (const match of orderMatches) {
      const entry = lineLookup.get(match.orderLineId);
      const intended = scenario.intendedPrices[match.variantId];
      if (entry === undefined || intended === undefined) {
        continue;
      }
      lineRefundInputs.push(toCoreLineRefundInput(entry.line, intended));
      resolvedMatches.push({ match, line: entry.line, intended });
    }

    const orderCalc = calculateOrderRefund({
      currency: scenario.currency,
      lines: lineRefundInputs,
      unallocatedRefundAmount: createMoney(
        order.unallocatedRefundAmount.amount,
        order.unallocatedRefundAmount.currency,
      ),
      maxRefundable: createMoney(order.maxRefundable.amount, order.maxRefundable.currency),
    });

    for (let idx = 0; idx < resolvedMatches.length; idx += 1) {
      const item = resolvedMatches[idx];
      const lineResult = orderCalc.lineResults[idx];
      if (item === undefined || lineResult === undefined) {
        continue;
      }

      const matchedWindow = item.match.evidence.window;
      affectedLineInputs.push({
        id: `${idPrefix}_al_${item.match.orderLineId}`,
        orderId: item.match.orderId,
        orderLineId: item.match.orderLineId,
        variantId: item.match.variantId,
        placedAtMs: order.placedAtMs,
        confidence: item.match.confidence,
        reasonCode: item.match.reasonCode,
        reason: item.match.reason,
        quantity: item.line.quantity,
        effectiveQuantity: lineResult.effectiveQuantity,
        unitPriceCharged: createMoney(
          item.line.unitPriceCharged.amount,
          item.line.unitPriceCharged.currency,
        ),
        intendedUnitPrice: createMoney(item.intended.amount, item.intended.currency),
        owedToCustomer: lineResult.owedToCustomer,
        merchantLoss: lineResult.merchantLoss,
        needsReview: lineResult.needsReview || orderCalc.needsReview,
        evidence: {
          windowVariantId: matchedWindow.variantId,
          sourceChangeId: matchedWindow.sourceChangeId,
          windowPosition: item.match.evidence.windowPosition,
          certainRange: matchedWindow.certainRange,
          uncertainRanges: matchedWindow.uncertainRanges,
          gracePeriodRange: matchedWindow.gracePeriodRange,
          discounts: item.line.discounts,
          tax: item.line.tax,
        },
      });
    }
  }

  return { intendedPrices, exposureWindows, affectedLines: affectedLineInputs };
}

/**
 * Seeds a local demo store with three realistic incidents produced by @makegood/simulator
 * and traced by @makegood/core so merchants and developers can inspect real PostgreSQL data.
 */
export async function seedDemoIncidentsForStore(
  db: MakegoodDb,
  storeId: string,
  shopDomain: string,
): Promise<void> {
  const existingStore = await getStoreById(db, storeId);
  if (existingStore === undefined) {
    await createStore(db, {
      id: storeId,
      shopDomain,
      currency: "USD",
      connectedAtMs: Date.UTC(2026, 11, 30, 12, 0, 0),
    });
  }

  const existingIncidents = await listIncidentsForStore(db, storeId);
  if (existingIncidents.length > 0) {
    return;
  }

  // 1. Primary overcharge incident (suggested, awaiting human price confirmation).
  const overcharge = createOverchargeScenario({
    seed: "makegood-demo-overcharge",
    productCount: 8,
    affectedVariantCount: 6,
    orderCount: 80,
    markupBasisPoints: 1_000,
    snapshotAtMs: Date.UTC(2026, 11, 30, 12, 0, 0),
  });

  // Save the primary catalog snapshot and price changes into price_intervals + changes.
  await saveCatalogSnapshot(
    db,
    storeId,
    overcharge.snapshot.map((s) => ({
      variantId: s.variantId,
      price: createMoney(s.price.amount, s.price.currency),
      capturedAtMs: s.capturedAtMs,
    })),
  );
  await recordPriceChanges(
    db,
    storeId,
    overcharge.changes.map((c) =>
      c.changedAtMs !== undefined
        ? {
            id: `${storeId}_${c.id}`,
            variantId: c.variantId,
            newPrice: createMoney(c.newPrice.amount, c.newPrice.currency),
            changedAtMs: c.changedAtMs,
            source: c.source,
          }
        : {
            id: `${storeId}_${c.id}`,
            variantId: c.variantId,
            newPrice: createMoney(c.newPrice.amount, c.newPrice.currency),
            earliestChangedAtMs: c.earliestChangedAtMs ?? 0,
            latestChangedAtMs: c.latestChangedAtMs ?? 0,
            source: c.source,
          },
    ),
  );

  const overchargeTraced = traceScenarioToDbInputs(overcharge, `${storeId}_inc1`);
  await createIncident(db, storeId, {
    id: `${storeId}_inc_overcharge_01`,
    status: "suggested",
    kind: "overcharge",
    title: "Sale-end agent raised 6 variants +10% above normal price",
    currency: overcharge.currency,
    gracePeriodMs: overcharge.gracePeriodMs,
    intendedPrices: overchargeTraced.intendedPrices,
    exposureWindows: overchargeTraced.exposureWindows,
  });
  await replaceAffectedLinesForIncident(
    db,
    storeId,
    `${storeId}_inc_overcharge_01`,
    overchargeTraced.affectedLines,
  );

  // 2. Messy-events overcharge incident (confirmed by merchant, includes uncertain-edge possible orders).
  const messy = createMessyScenario({
    seed: "makegood-demo-messy",
    productCount: 6,
    affectedVariantCount: 4,
    orderCount: 60,
    markupBasisPoints: 1_500,
    snapshotAtMs: Date.UTC(2026, 11, 29, 9, 0, 0),
  });
  const messyTraced = traceScenarioToDbInputs(messy, `${storeId}_inc2`);
  await createIncident(db, storeId, {
    id: `${storeId}_inc_messy_02`,
    status: "confirmed",
    kind: "overcharge",
    title: "Bulk CSV import raised 4 variants +15% with missed webhooks",
    currency: messy.currency,
    gracePeriodMs: messy.gracePeriodMs,
    intendedPrices: messyTraced.intendedPrices,
    exposureWindows: messyTraced.exposureWindows,
    confirmedBy: "merchant_owner",
    confirmedAtMs: Date.UTC(2026, 11, 29, 15, 30, 0),
  });
  await replaceAffectedLinesForIncident(
    db,
    storeId,
    `${storeId}_inc_messy_02`,
    messyTraced.affectedLines,
  );

  // 3. Undercharge incident (suggested, shows $0.00 customer refund and exact merchant loss).
  const undercharge = createUnderchargeScenario({
    seed: "makegood-demo-undercharge",
    productCount: 6,
    affectedVariantCount: 3,
    orderCount: 50,
    markdownBasisPoints: 9_000,
    snapshotAtMs: Date.UTC(2026, 11, 28, 10, 0, 0),
  });
  const underchargeTraced = traceScenarioToDbInputs(undercharge, `${storeId}_inc3`);
  await createIncident(db, storeId, {
    id: `${storeId}_inc_undercharge_03`,
    status: "suggested",
    kind: "undercharge",
    title: "Clearance rule accidentally dropped 3 variants by 90%",
    currency: undercharge.currency,
    gracePeriodMs: undercharge.gracePeriodMs,
    intendedPrices: underchargeTraced.intendedPrices,
    exposureWindows: underchargeTraced.exposureWindows,
  });
  await replaceAffectedLinesForIncident(
    db,
    storeId,
    `${storeId}_inc_undercharge_03`,
    underchargeTraced.affectedLines,
  );
}

/**
 * Ensures local demo mode has seeded realistic data for `storeId` once per process.
 */
export async function ensureDemoStoreSeeded(
  db: MakegoodDb,
  storeId: string,
  shopDomain: string,
): Promise<void> {
  const globalStore = globalThis as GlobalWithSeededStores;
  if (globalStore[SEEDED_STORES_SYMBOL] === undefined) {
    globalStore[SEEDED_STORES_SYMBOL] = new Set<string>();
  }
  if (globalStore[SEEDED_STORES_SYMBOL].has(storeId)) {
    return;
  }

  await seedDemoIncidentsForStore(db, storeId, shopDomain);
  globalStore[SEEDED_STORES_SYMBOL].add(storeId);
}
