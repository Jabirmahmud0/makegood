export {
  generateCatalog,
  type CatalogOptions,
  type SimulatedCatalog,
  type SimulatedMoney,
  type SimulatedProduct,
  type SimulatedVariant,
} from "./catalog.js";
export {
  createMessyScenario,
  type MessyDeliveryStats,
  type MessyScenario,
  type MessyScenarioOptions,
} from "./messy-scenarios.js";
export {
  generateOrders,
  type OrderGeneratorOptions,
  type SimulatedDiscount,
  type SimulatedFixedDiscount,
  type SimulatedFreeShippingDiscount,
  type SimulatedOrder,
  type SimulatedOrderLine,
  type SimulatedPercentageDiscount,
  type SimulatedTax,
  type SimulatedTaxMode,
  type UnitPriceResolver,
} from "./orders.js";
export { createSeededRandom, type RandomSeed, type SeededRandom } from "./random.js";
export {
  buildIndependentAnswerKey,
  createOverchargeScenario,
  createUnderchargeScenario,
  DEFAULT_SCENARIO_GRACE_PERIOD_MS,
  DEFAULT_SCENARIO_SNAPSHOT_AT_MS,
  type BaseScenarioOptions,
  type ExpectedConfidence,
  type ExpectedLineAnswer,
  type ExpectedOrderAnswer,
  type OverchargeScenarioOptions,
  type ScenarioAnswerKey,
  type ScenarioAnswerSummary,
  type ScenarioKind,
  type SimulatedPriceChange,
  type SimulatedPriceSnapshot,
  type SimulatedScenario,
  type UnderchargeScenarioOptions,
  type VariantObservedBounds,
} from "./scenarios.js";
