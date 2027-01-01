import { DEFAULT_GRACE_PERIOD_MS, DEFAULT_INCIDENT_SUGGESTION_SETTINGS } from "@makegood/core";
import { eq } from "drizzle-orm";
import { type MakegoodDb } from "./client.js";
import { stores, type StoreSettingsRecord } from "./schema.js";

export interface CreateStoreInput {
  readonly id: string;
  readonly shopDomain: string;
  readonly currency: string;
  /** Already-encrypted access token (never pass plaintext secrets). */
  readonly encryptedAccessToken?: string | null;
  readonly settings?: Partial<StoreSettingsRecord>;
  readonly connectedAtMs: number;
}

export type StoreRecord = typeof stores.$inferSelect;

export const DEFAULT_STORE_SETTINGS: StoreSettingsRecord = {
  gracePeriodMs: DEFAULT_GRACE_PERIOD_MS,
  bulkVariantThreshold: DEFAULT_INCIDENT_SUGGESTION_SETTINGS.bulkVariantThreshold,
  bulkWindowMs: DEFAULT_INCIDENT_SUGGESTION_SETTINGS.bulkWindowMs,
  largePriceMoveBasisPoints: DEFAULT_INCIDENT_SUGGESTION_SETTINGS.largePriceMoveBasisPoints,
};

export async function createStore(db: MakegoodDb, input: CreateStoreInput): Promise<StoreRecord> {
  const settingsJson: StoreSettingsRecord = {
    gracePeriodMs: input.settings?.gracePeriodMs ?? DEFAULT_STORE_SETTINGS.gracePeriodMs,
    bulkVariantThreshold:
      input.settings?.bulkVariantThreshold ?? DEFAULT_STORE_SETTINGS.bulkVariantThreshold,
    bulkWindowMs: input.settings?.bulkWindowMs ?? DEFAULT_STORE_SETTINGS.bulkWindowMs,
    largePriceMoveBasisPoints:
      input.settings?.largePriceMoveBasisPoints ?? DEFAULT_STORE_SETTINGS.largePriceMoveBasisPoints,
    ...(input.settings?.planSecondConfirmationLimitAmount !== undefined
      ? { planSecondConfirmationLimitAmount: input.settings.planSecondConfirmationLimitAmount }
      : {}),
  };

  const rows = await db
    .insert(stores)
    .values({
      id: input.id,
      shopDomain: input.shopDomain,
      currency: input.currency,
      encryptedAccessToken: input.encryptedAccessToken ?? null,
      settingsJson,
      connectedAt: new Date(input.connectedAtMs),
    })
    .returning();

  const created = rows[0];
  if (created === undefined) {
    throw new Error(`Failed to insert store "${input.id}"`);
  }
  return created;
}

export async function getStoreById(
  db: MakegoodDb,
  storeId: string,
): Promise<StoreRecord | undefined> {
  const rows = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
  return rows[0];
}

export async function getStoreByDomain(
  db: MakegoodDb,
  shopDomain: string,
): Promise<StoreRecord | undefined> {
  const rows = await db.select().from(stores).where(eq(stores.shopDomain, shopDomain)).limit(1);
  return rows[0];
}
