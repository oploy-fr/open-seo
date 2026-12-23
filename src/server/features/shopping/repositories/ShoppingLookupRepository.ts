import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { DB_BATCH_SIZE, runBatch } from "@/db/runBatch";
import {
  shoppingChecks,
  shoppingLookups,
  shoppingOffers,
  shoppingProducts,
} from "@/db/schema";
import { ShoppingOfferMatch, ShoppingStatus } from "@/shared/shopping";
import { chunks, IDS_PER_STATEMENT } from "./chunks";

type OfferInsert = typeof shoppingOffers.$inferInsert;
type OfferSource = NonNullable<OfferInsert["source"]>;

async function getLookups(checkId: string) {
  return db
    .select()
    .from(shoppingLookups)
    .where(eq(shoppingLookups.checkId, checkId));
}

async function getLookupInProject(projectId: string, lookupId: string) {
  return (
    (
      await db
        .select({
          id: shoppingLookups.id,
          checkId: shoppingLookups.checkId,
          stage: shoppingLookups.stage,
          ourPrice: shoppingLookups.ourPrice,
          product: shoppingProducts,
        })
        .from(shoppingLookups)
        .innerJoin(
          shoppingChecks,
          eq(shoppingChecks.id, shoppingLookups.checkId),
        )
        .innerJoin(
          shoppingProducts,
          eq(shoppingProducts.id, shoppingLookups.productId),
        )
        .where(
          and(
            eq(shoppingChecks.projectId, projectId),
            eq(shoppingLookups.id, lookupId),
          ),
        )
        .limit(1)
    )[0] ?? null
  );
}

async function updateLookup(
  lookupId: string,
  values: Partial<typeof shoppingLookups.$inferInsert>,
) {
  await db
    .update(shoppingLookups)
    .set(values)
    .where(eq(shoppingLookups.id, lookupId));
}

async function failLookups(checkId: string, ids: string[], error: string) {
  const now = new Date().toISOString();
  for (const group of chunks(ids, IDS_PER_STATEMENT)) {
    await db
      .update(shoppingLookups)
      .set({ status: ShoppingStatus.Failed, error, completedAt: now })
      .where(
        and(
          eq(shoppingLookups.checkId, checkId),
          inArray(shoppingLookups.id, group),
        ),
      );
  }
}

/**
 * Replaces a lookup's offers from one source and updates the lookup in one
 * batch.
 */
async function saveOffers(
  lookupId: string,
  source: OfferSource,
  offers: OfferInsert[],
  lookup: Partial<typeof shoppingLookups.$inferInsert>,
) {
  await runBatch((tx) => [
    tx
      .delete(shoppingOffers)
      .where(
        and(
          eq(shoppingOffers.lookupId, lookupId),
          eq(shoppingOffers.source, source),
        ),
      ),
    ...chunks(offers).map((group) =>
      tx
        .insert(shoppingOffers)
        .values(group.map((offer) => ({ ...offer, source }))),
    ),
    tx
      .update(shoppingLookups)
      .set(lookup)
      .where(eq(shoppingLookups.id, lookupId)),
  ]);
}

/**
 * Moves lookups from choosing to their sellers stage and returns the ones
 * this caller moved, so two overlapping ticks never post the same sellers.
 */
async function claimForSellers(ids: string[]) {
  const claimed: string[] = [];
  for (const group of chunks(ids, IDS_PER_STATEMENT)) {
    const rows = await db
      .update(shoppingLookups)
      .set({ stage: "sellers" })
      .where(
        and(
          inArray(shoppingLookups.id, group),
          eq(shoppingLookups.stage, "choose"),
        ),
      )
      .returning({ id: shoppingLookups.id });
    claimed.push(...rows.map((row) => row.id));
  }
  return claimed;
}

/** Marks the search offers of the picked Google products as ours. */
async function markPickedOffers(lookupId: string, offerIds: string[]) {
  const searchOffers = and(
    eq(shoppingOffers.lookupId, lookupId),
    eq(shoppingOffers.source, "search"),
  );
  await runBatch((tx) => [
    tx
      .update(shoppingOffers)
      .set({ match: ShoppingOfferMatch.Other })
      .where(searchOffers),
    ...chunks(offerIds, IDS_PER_STATEMENT).map((ids) =>
      tx
        .update(shoppingOffers)
        .set({ match: ShoppingOfferMatch.Match })
        .where(and(searchOffers, inArray(shoppingOffers.id, ids))),
    ),
  ]);
}

async function getOffers(lookupIds: string[]) {
  const rows: (typeof shoppingOffers.$inferSelect)[] = [];
  for (const group of chunks(lookupIds, DB_BATCH_SIZE)) {
    rows.push(
      ...(await db
        .select()
        .from(shoppingOffers)
        .where(inArray(shoppingOffers.lookupId, group))
        .orderBy(asc(shoppingOffers.lookupId), asc(shoppingOffers.rank))),
    );
  }
  return rows;
}

/** A check's lookups and the offers each one found. */
export const ShoppingLookupRepository = {
  getLookups,
  getLookupInProject,
  updateLookup,
  failLookups,
  saveOffers,
  claimForSellers,
  markPickedOffers,
  getOffers,
};
