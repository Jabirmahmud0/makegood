import { createSeededRandom, type RandomSeed, type SeededRandom } from "./random.js";

/**
 * Whole-number monetary amount in the smallest currency unit plus 3-letter ISO 4217 currency code.
 * Defined independently from @makegood/core so the simulator never shares engine internals.
 */
export interface SimulatedMoney {
  readonly amount: number;
  readonly currency: string;
}

export interface SimulatedVariant {
  readonly variantId: string;
  readonly productId: string;
  readonly sku: string;
  readonly title: string;
  readonly category: string;
  readonly price: SimulatedMoney;
}

export interface SimulatedProduct {
  readonly productId: string;
  readonly title: string;
  readonly category: string;
  readonly variants: readonly SimulatedVariant[];
}

export interface SimulatedCatalog {
  readonly seed: RandomSeed;
  readonly currency: string;
  readonly products: readonly SimulatedProduct[];
  readonly variants: readonly SimulatedVariant[];
}

export interface CatalogOptions {
  readonly seed: RandomSeed;
  /** Number of products to generate (default 30). */
  readonly productCount?: number;
  /** Minimum variants per product (default 1). */
  readonly minVariantsPerProduct?: number;
  /** Maximum variants per product (default 4). */
  readonly maxVariantsPerProduct?: number;
  /** 3-letter uppercase ISO 4217 currency code (default "USD"). */
  readonly currency?: string;
  /** Minimum variant price in smallest currency unit (default 1_500). */
  readonly minPriceAmount?: number;
  /** Maximum variant price in smallest currency unit (default 25_000). */
  readonly maxPriceAmount?: number;
}

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND"]);

const CATEGORIES = [
  {
    name: "Apparel",
    skuPrefix: "APP",
    adjectives: ["Classic", "Heavyweight", "Everyday", "Merino", "Linen", "Structured"],
    nouns: ["Tee", "Hoodie", "Overshirt", "Jacket", "Sweater", "Chino"],
    options: ["Small", "Medium", "Large", "XL", "Navy", "Olive"],
  },
  {
    name: "Footwear",
    skuPrefix: "FTW",
    adjectives: ["Trail", "Canvas", "Leather", "Low-Top", "Runner", "Suede"],
    nouns: ["Sneaker", "Boot", "Loafer", "Sandal", "Trainer", "Slip-On"],
    options: ["Size 8", "Size 9", "Size 10", "Size 11", "Charcoal", "Sand"],
  },
  {
    name: "Home",
    skuPrefix: "HOM",
    adjectives: ["Ceramic", "Cast Iron", "Woven", "Brushed", "Stoneware", "Walnut"],
    nouns: ["Mug", "Kettle", "Throw", "Lamp", "Tray", "Carafe"],
    options: ["Matte Black", "Cream", "Sage", "Terracotta", "Standard", "Large"],
  },
  {
    name: "Accessories",
    skuPrefix: "ACC",
    adjectives: ["Waxed", "Minimal", "Travel", "Everyday", "Compact", "Braided"],
    nouns: ["Backpack", "Wallet", "Belt", "Cap", "Tote", "Pouch"],
    options: ["Black", "Tan", "Forest", "Slate", "One Size", "Wide"],
  },
] as const;

const RETAIL_CENTS_ENDINGS = [0, 50, 95, 99] as const;

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} (${String(value)}) must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} (${String(value)}) must be a non-negative safe integer`);
  }
  return value;
}

function generateRetailPrice(
  rng: SeededRandom,
  currency: string,
  minAmount: number,
  maxAmount: number,
): SimulatedMoney {
  const raw = rng.nextInt(minAmount, maxAmount);

  // Snap to realistic retail price endings when the range is wide enough,
  // while guaranteeing the final integer always stays within [minAmount, maxAmount].
  if (maxAmount - minAmount >= 200) {
    const step = ZERO_DECIMAL_CURRENCIES.has(currency) ? 100 : 100;
    const base = Math.floor(raw / step) * step;
    const ending = ZERO_DECIMAL_CURRENCIES.has(currency) ? 0 : rng.pick(RETAIL_CENTS_ENDINGS);
    const snapped = base + ending;
    if (snapped >= minAmount && snapped <= maxAmount) {
      return { amount: snapped, currency };
    }
  }

  return { amount: raw, currency };
}

/**
 * Generates a realistic, repeatable store catalog from a seed.
 * Calling `generateCatalog` with the same options and seed always returns the exact same catalog.
 */
export function generateCatalog(options: CatalogOptions): SimulatedCatalog {
  const currency = options.currency ?? "USD";
  if (!CURRENCY_CODE_PATTERN.test(currency)) {
    throw new RangeError(
      `Invalid currency code "${currency}": expected a 3-letter uppercase ISO 4217 code`,
    );
  }

  const productCount = assertPositiveInteger(options.productCount ?? 30, "options.productCount");
  const minVariants = assertPositiveInteger(
    options.minVariantsPerProduct ?? 1,
    "options.minVariantsPerProduct",
  );
  const maxVariants = assertPositiveInteger(
    options.maxVariantsPerProduct ?? 4,
    "options.maxVariantsPerProduct",
  );
  if (maxVariants < minVariants) {
    throw new RangeError(
      `options.maxVariantsPerProduct (${String(maxVariants)}) must be >= options.minVariantsPerProduct (${String(minVariants)})`,
    );
  }

  const minPriceAmount = assertNonNegativeInteger(
    options.minPriceAmount ?? 1_500,
    "options.minPriceAmount",
  );
  const maxPriceAmount = assertNonNegativeInteger(
    options.maxPriceAmount ?? 25_000,
    "options.maxPriceAmount",
  );
  if (maxPriceAmount < minPriceAmount) {
    throw new RangeError(
      `options.maxPriceAmount (${String(maxPriceAmount)}) must be >= options.minPriceAmount (${String(minPriceAmount)})`,
    );
  }

  const rng = createSeededRandom(options.seed).fork("catalog");
  const products: SimulatedProduct[] = [];
  const allVariants: SimulatedVariant[] = [];
  let nextVariantIndex = 1;

  for (let p = 1; p <= productCount; p += 1) {
    const categorySpec = rng.pick(CATEGORIES);
    const productId = `prod_${String(p).padStart(4, "0")}`;
    const title = `${rng.pick(categorySpec.adjectives)} ${rng.pick(categorySpec.nouns)} #${String(p)}`;
    const variantCount = rng.nextInt(minVariants, maxVariants);
    const basePrice = generateRetailPrice(rng, currency, minPriceAmount, maxPriceAmount);

    const productVariants: SimulatedVariant[] = [];
    for (let v = 0; v < variantCount; v += 1) {
      const variantId = `var_${String(nextVariantIndex).padStart(5, "0")}`;
      nextVariantIndex += 1;

      const optionLabel =
        v < categorySpec.options.length
          ? (categorySpec.options[v] ?? `Option ${String(v + 1)}`)
          : `Option ${String(v + 1)}`;

      // Slight per-variant price spread (e.g., larger sizes/materials) while staying in bounds.
      const offsetSteps = v === 0 ? 0 : rng.nextInt(-2, 4) * 100;
      const variantAmount = Math.min(
        maxPriceAmount,
        Math.max(minPriceAmount, basePrice.amount + offsetSteps),
      );

      const variant: SimulatedVariant = {
        variantId,
        productId,
        sku: `${categorySpec.skuPrefix}-${String(p).padStart(4, "0")}-${String(v + 1).padStart(2, "0")}`,
        title: `${title} - ${optionLabel}`,
        category: categorySpec.name,
        price: { amount: variantAmount, currency },
      };

      productVariants.push(variant);
      allVariants.push(variant);
    }

    products.push({
      productId,
      title,
      category: categorySpec.name,
      variants: productVariants,
    });
  }

  return {
    seed: options.seed,
    currency,
    products,
    variants: allVariants,
  };
}
