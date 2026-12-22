import { groupByProp } from "remeda";
import {
  createDataforseoClient,
  fetchShoppingProductTaskResult,
  fetchShoppingSellersTaskResult,
  MAX_TASKS_PER_POST,
} from "@/server/lib/dataforseo";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import {
  isSameSeller,
  isShoppingCheckActive,
  titleHasBrand,
  matchShoppingOffer,
  SHOPPING_DEPTH,
  ShoppingOfferMatch,
  ShoppingStatus,
} from "@/shared/shopping";
import {
  ShoppingRepository as repo,
  type ShoppingCheckRow,
  type ShoppingProductRow,
} from "../repositories/ShoppingRepository";
import {
  chooseGoogleProducts,
  googleProductCandidates,
} from "./shoppingProductChoice";

const POST_FAILED = "Google Shopping did not accept this search.";
const SEARCH_FAILED = "Google Shopping could not complete this search.";
const TIMED_OUT =
  "This search did not finish in time. It may still have used credits.";
// Queued Google Shopping tasks usually finish within minutes; a check still
// waiting after this long is closed with what it has.
const CHECK_TIMEOUT_MS = 6 * 60 * 60_000;
const UNPOSTED_TIMEOUT_MS = 15 * 60_000;
// Collections per check per tick, six at a time like the other Worker calls.
const COLLECT_PER_TICK = 120;
const COLLECT_CONCURRENCY = 6;
// Google products picked per check per tick; the model sees 20 per call.
const CHOOSE_PER_TICK = 200;
// Sellers read per Google product. Ten is one billed unit.
const SELLERS_DEPTH = 10;
// Seller offers rank after the search results of the same lookup.
const SELLER_RANK_OFFSET = 1000;
const SELLERS_FAILED = "Google Shopping could not list this product's sellers.";

/** The Google Shopping search for one product. */
export function shoppingQuery(product: ShoppingProductRow) {
  if (product.searchQuery?.trim()) return product.searchQuery.trim();
  const title = product.title.trim();
  const brand = product.brand?.trim();
  return brand && !titleHasBrand(title, brand) ? `${brand} ${title}` : title;
}

/**
 * Posts every queued search of a check (charged at post time) and marks the
 * check running. Rejected entries fail their lookup instead of being bought
 * again.
 */
export async function submitShoppingCheck(
  check: ShoppingCheckRow,
  location: { locationCode: number; languageCode: string },
  customer: BillingCustomerContext,
) {
  const lookups = (await repo.getLookups(check.id)).filter(
    (lookup) => lookup.status === ShoppingStatus.Queued && !lookup.taskId,
  );
  const client = createDataforseoClient(customer);
  for (let offset = 0; offset < lookups.length; offset += MAX_TASKS_PER_POST) {
    const group = lookups.slice(offset, offset + MAX_TASKS_PER_POST);
    let taskIds = new Map<string, string>();
    try {
      taskIds = await client.merchant.shoppingTaskPost({
        tasks: group.map((lookup) => ({
          tag: lookup.id,
          keyword: lookup.query,
        })),
        locationCode: location.locationCode,
        languageCode: location.languageCode,
        depth: SHOPPING_DEPTH,
      });
    } catch (error) {
      console.error(
        `[shopping] task_post for check ${check.id} failed:`,
        error,
      );
    }
    await Promise.all(
      group.map((lookup) => {
        const taskId = taskIds.get(lookup.id);
        return taskId
          ? repo.updateLookup(lookup.id, {
              taskId,
              status: ShoppingStatus.Running,
            })
          : repo.updateLookup(lookup.id, {
              status: ShoppingStatus.Failed,
              error: POST_FAILED,
              completedAt: new Date().toISOString(),
            });
      }),
    );
  }
  await repo.updateCheck(check.projectId, check.id, {
    status: ShoppingStatus.Running,
  });
}

/** The project a check belongs to: its market and its own shop. */
type CheckSite = {
  domain: string | null;
  name: string;
  locationCode: number;
  languageCode: string;
};

/**
 * Moves a running check forward and closes it once no lookup is left. Each
 * lookup searches Google Shopping, picks the Google product that is our
 * product, then reads that product's sellers. Collecting is free and
 * idempotent; picking is passed only by the cron, as it posts the sellers
 * tasks and calls the model.
 */
export async function collectShoppingCheck(
  check: ShoppingCheckRow,
  choose?: { customer: BillingCustomerContext; site: CheckSite },
) {
  const [lookups, products] = await Promise.all([
    repo.getLookups(check.id),
    repo.listAllProducts(check.projectId),
  ]);
  const byId = new Map(products.map((product) => [product.id, product]));
  const running = lookups.filter(
    (lookup) => lookup.status === ShoppingStatus.Running,
  );
  const fetchable = running
    .filter((lookup) =>
      lookup.stage === "sellers"
        ? lookup.sellersTaskId
        : lookup.stage !== "choose" && lookup.taskId,
    )
    .slice(0, COLLECT_PER_TICK);
  for (
    let offset = 0;
    offset < fetchable.length;
    offset += COLLECT_CONCURRENCY
  ) {
    await Promise.all(
      fetchable
        .slice(offset, offset + COLLECT_CONCURRENCY)
        .map((lookup) => collectLookup(lookup, byId.get(lookup.productId))),
    );
  }
  if (choose) {
    const toChoose = (await repo.getLookups(check.id)).filter(
      (lookup) =>
        lookup.status === ShoppingStatus.Running && lookup.stage === "choose",
    );
    await chooseAndPostSellers(
      check,
      toChoose.slice(0, CHOOSE_PER_TICK),
      byId,
      choose,
    );
  }

  const age = Date.now() - Date.parse(check.createdAt);
  let left = (await repo.getLookups(check.id)).filter((lookup) =>
    isShoppingCheckActive(lookup.status),
  );
  // Searches never posted (the request that started the check died) are not
  // bought later: the check closes with what it has.
  const unposted = left.filter((lookup) => !lookup.taskId);
  if (unposted.length && age > UNPOSTED_TIMEOUT_MS) {
    await repo.failLookups(
      check.id,
      unposted.map((lookup) => lookup.id),
      POST_FAILED,
    );
    left = left.filter((lookup) => lookup.taskId);
  }
  if (left.length && age < CHECK_TIMEOUT_MS) return;
  if (left.length)
    await repo.failLookups(
      check.id,
      left.map((lookup) => lookup.id),
      TIMED_OUT,
    );
  await finalizeShoppingCheck(check);
}

async function finalizeShoppingCheck(check: ShoppingCheckRow, error?: string) {
  const lookups = await repo.getLookups(check.id);
  const completed = lookups.filter(
    (lookup) => lookup.status === ShoppingStatus.Completed,
  ).length;
  await repo.updateCheck(check.projectId, check.id, {
    status:
      completed > 0 && completed === lookups.length
        ? ShoppingStatus.Completed
        : completed > 0
          ? ShoppingStatus.Partial
          : ShoppingStatus.Failed,
    error: error ?? null,
    completedAt: new Date().toISOString(),
  });
}

type LookupRow = Awaited<ReturnType<typeof repo.getLookups>>[number];

async function collectLookup(
  lookup: LookupRow,
  product: ShoppingProductRow | undefined,
) {
  const sellers = lookup.stage === "sellers";
  try {
    const outcome = sellers
      ? await fetchShoppingSellersTaskResult(lookup.sellersTaskId!)
      : await fetchShoppingProductTaskResult(lookup.taskId!);
    if (outcome.status === "pending") return;
    if (outcome.status === "failed" || !product) {
      await repo.updateLookup(lookup.id, {
        status: ShoppingStatus.Failed,
        error: sellers ? SELLERS_FAILED : SEARCH_FAILED,
        completedAt: new Date().toISOString(),
      });
      return;
    }
    if (sellers) {
      // Every seller of the Google product sells our product.
      await repo.saveOffers(
        lookup.id,
        "sellers",
        outcome.offers.map((offer) => ({
          id: `${lookup.id}:${SELLER_RANK_OFFSET + offer.rank}`,
          lookupId: lookup.id,
          ...offer,
          rank: SELLER_RANK_OFFSET + offer.rank,
          match: ShoppingOfferMatch.Match,
          matchScore: 1,
        })),
        {
          stage: "done",
          status: ShoppingStatus.Completed,
          error: null,
          completedAt: new Date().toISOString(),
        },
      );
      return;
    }
    await repo.saveOffers(
      lookup.id,
      "search",
      outcome.offers.map((offer) => {
        const { match, score } = matchShoppingOffer(product, offer.title);
        return {
          id: `${lookup.id}:${offer.rank}`,
          lookupId: lookup.id,
          ...offer,
          match,
          matchScore: score,
        };
      }),
      { stage: "choose" },
    );
  } catch (error) {
    // A transient task_get failure is retried on the next tick.
    console.warn(`[shopping] lookup ${lookup.id} not collected:`, error);
  }
}

/**
 * Picks the Google products of each searched lookup and posts a sellers
 * task. Lookups whose search found no product that is ours complete with no
 * market price.
 */
async function chooseAndPostSellers(
  check: ShoppingCheckRow,
  lookups: LookupRow[],
  products: Map<string, ShoppingProductRow>,
  { customer, site }: { customer: BillingCustomerContext; site: CheckSite },
) {
  const claimed = new Set(
    await repo.claimForSellers(lookups.map((lookup) => lookup.id)),
  );
  const mine = lookups.filter((lookup) => claimed.has(lookup.id));
  if (!mine.length) return;
  const offers = groupByProp(
    (await repo.getOffers(mine.map((lookup) => lookup.id))).filter(
      (offer) => offer.source === "search",
    ),
    "lookupId",
  );
  const own = site.domain ? { domain: site.domain, name: site.name } : null;
  const isOwn = (offer: { seller: string | null; domain: string | null }) =>
    own ? isSameSeller(offer, own) : false;
  const chosen = await chooseGoogleProducts(
    mine.flatMap((lookup) => {
      const product = products.get(lookup.productId);
      if (!product) return [];
      return [
        {
          key: lookup.id,
          product,
          ourPrice: lookup.ourPrice,
          candidates: googleProductCandidates(
            product,
            offers[lookup.id] ?? [],
            isOwn,
          ),
        },
      ];
    }),
    customer,
  );
  const now = new Date().toISOString();
  // The search offers of the picked Google products are the market, with
  // the sellers of the one most shops list under.
  await Promise.all(
    mine.map((lookup) =>
      repo.markPickedOffers(
        lookup.id,
        (chosen.get(lookup.id) ?? []).flatMap((pick) => pick.offerIds),
      ),
    ),
  );
  const picked = mine.flatMap((lookup) => {
    const picks = chosen.get(lookup.id) ?? [];
    if (!picks.length) return [];
    const choice = picks.reduce((best, pick) =>
      pick.offerIds.length > best.offerIds.length ? pick : best,
    );
    return [{ lookup, choice }];
  });
  const done = {
    stage: "done" as const,
    status: ShoppingStatus.Completed,
    error: null,
    completedAt: now,
  };
  await Promise.all(
    mine
      .filter((lookup) => !chosen.get(lookup.id)?.length)
      .map((lookup) => repo.updateLookup(lookup.id, done)),
  );
  const client = createDataforseoClient(customer);
  for (let offset = 0; offset < picked.length; offset += MAX_TASKS_PER_POST) {
    const group = picked.slice(offset, offset + MAX_TASKS_PER_POST);
    let taskIds = new Map<string, string>();
    try {
      taskIds = await client.merchant.shoppingSellersTaskPost({
        tasks: group.map(({ lookup, choice }) => ({
          tag: lookup.id,
          googleProductId: choice.googleProductId,
          googleDataDocid: choice.googleDataDocid,
          googleGid: choice.googleGid,
        })),
        locationCode: site.locationCode,
        languageCode: site.languageCode,
        depth: SELLERS_DEPTH,
      });
    } catch (error) {
      console.error(
        `[shopping] sellers task_post for check ${check.id} failed:`,
        error,
      );
    }
    await Promise.all(
      group.map(({ lookup, choice }) => {
        const sellersTaskId = taskIds.get(lookup.id);
        // Without its sellers, the picked search offers still compare.
        return repo.updateLookup(
          lookup.id,
          sellersTaskId
            ? { sellersTaskId, googleProductTitle: choice.title }
            : { ...done, googleProductTitle: choice.title },
        );
      }),
    );
  }
}
