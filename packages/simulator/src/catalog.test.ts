import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generateCatalog } from "./catalog.js";

describe("Repeatable product catalog", () => {
  it("gives the exact same catalog for the same seed", () => {
    const first = generateCatalog({ seed: "store-seed-1", productCount: 25 });
    const second = generateCatalog({ seed: "store-seed-1", productCount: 25 });

    expect(second).toEqual(first);
    expect(first.products).toHaveLength(25);
    expect(first.variants.length).toBeGreaterThanOrEqual(25);
  });

  it("gives different catalogs for different seeds", () => {
    const catalogA = generateCatalog({ seed: 101, productCount: 20 });
    const catalogB = generateCatalog({ seed: 202, productCount: 20 });

    expect(catalogA.variants).not.toEqual(catalogB.variants);
  });

  it("supports custom variant counts, price bounds, and zero-decimal currencies like JPY", () => {
    const catalog = generateCatalog({
      seed: "tokyo-shop",
      productCount: 15,
      minVariantsPerProduct: 2,
      maxVariantsPerProduct: 3,
      currency: "JPY",
      minPriceAmount: 1_000,
      maxPriceAmount: 15_000,
    });

    expect(catalog.currency).toBe("JPY");
    expect(catalog.products).toHaveLength(15);

    for (const product of catalog.products) {
      expect(product.variants.length).toBeGreaterThanOrEqual(2);
      expect(product.variants.length).toBeLessThanOrEqual(3);
      for (const variant of product.variants) {
        expect(variant.price.currency).toBe("JPY");
        expect(Number.isSafeInteger(variant.price.amount)).toBe(true);
        expect(variant.price.amount).toBeGreaterThanOrEqual(1_000);
        expect(variant.price.amount).toBeLessThanOrEqual(15_000);
      }
    }
  });

  it("rejects invalid catalog options", () => {
    expect(() => generateCatalog({ seed: 1, productCount: 0 })).toThrow(RangeError);
    expect(() => generateCatalog({ seed: 1, currency: "usd" })).toThrow(RangeError);
    expect(() =>
      generateCatalog({ seed: 1, minVariantsPerProduct: 4, maxVariantsPerProduct: 2 }),
    ).toThrow(RangeError);
    expect(() =>
      generateCatalog({ seed: 1, minPriceAmount: 5_000, maxPriceAmount: 1_000 }),
    ).toThrow(RangeError);
    expect(() => generateCatalog({ seed: 1, minPriceAmount: -100 })).toThrow(RangeError);
  });

  describe("properties", () => {
    it("is repeatable and produces unique IDs/SKUs with integer prices within bounds for any seed", async () => {
      await fc.assert(
        fc.property(
          fc.oneof(fc.integer({ min: -1_000_000, max: 1_000_000 }), fc.string({ minLength: 1 })),
          fc.integer({ min: 1, max: 20 }),
          fc.integer({ min: 1, max: 4 }),
          fc.integer({ min: 0, max: 3 }),
          fc.constantFrom("USD", "EUR", "GBP", "JPY"),
          fc.integer({ min: 0, max: 20_000 }),
          fc.integer({ min: 0, max: 50_000 }),
          (seed, productCount, minVariants, extraVariants, currency, minPrice, priceSpan) => {
            const options = {
              seed,
              productCount,
              minVariantsPerProduct: minVariants,
              maxVariantsPerProduct: minVariants + extraVariants,
              currency,
              minPriceAmount: minPrice,
              maxPriceAmount: minPrice + priceSpan,
            };

            const catalogA = generateCatalog(options);
            const catalogB = generateCatalog(options);
            expect(catalogB).toEqual(catalogA);

            const productIds = new Set(catalogA.products.map((p) => p.productId));
            const variantIds = new Set(catalogA.variants.map((v) => v.variantId));
            const skus = new Set(catalogA.variants.map((v) => v.sku));

            expect(productIds.size).toBe(productCount);
            expect(variantIds.size).toBe(catalogA.variants.length);
            expect(skus.size).toBe(catalogA.variants.length);

            const flattened = catalogA.products.flatMap((p) => p.variants);
            expect(catalogA.variants).toEqual(flattened);

            for (const variant of catalogA.variants) {
              expect(variant.price.currency).toBe(currency);
              expect(Number.isSafeInteger(variant.price.amount)).toBe(true);
              expect(variant.price.amount).toBeGreaterThanOrEqual(minPrice);
              expect(variant.price.amount).toBeLessThanOrEqual(minPrice + priceSpan);
            }
          },
        ),
      );
    });
  });
});
