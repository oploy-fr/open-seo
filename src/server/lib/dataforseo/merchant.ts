import { z } from "zod";
import { dataforseoGet, dataforseoPost } from "@/server/lib/dataforseo/core";
import { MAX_TASKS_PER_POST } from "@/server/lib/dataforseo/shared";
import {
  DataforseoChargedTaskError,
  failedResponseError,
  invalidFieldName,
  isNoResultsTask,
  isTaskInProgress,
  type DataforseoApiResponse,
  type DataforseoItemsTask,
  type DataforseoTaskLike,
} from "@/server/lib/dataforseo/envelope";
import { AppError } from "@/server/lib/errors";

// ---------------------------------------------------------------------------
// Google Shopping product searches (shopping price tracking). Merchant has no
// live endpoint: task_post (charged, one SERP of up to 40 results per task)
// then task_get (free) once the task is done, usually within minutes.
// ---------------------------------------------------------------------------

interface ShoppingTaskInput {
  /** Echoed back on the task, so ids map to lookups without relying on order. */
  tag: string;
  keyword: string;
}

/** One Google product, by any of the ids Google gave it. */
export interface GoogleProductIds {
  googleProductId: string | null;
  googleDataDocid: string | null;
  googleGid: string | null;
}

/**
 * Posts one Google Shopping search per input and returns the task id per
 * tag, missing where DataForSEO rejected an entry. Not retried on a 5xx,
 * which does not prove the post went unbilled.
 */
export async function postShoppingProductTasks(input: {
  tasks: ShoppingTaskInput[];
  locationCode: number;
  languageCode: string;
  depth: number;
}): Promise<DataforseoApiResponse<Map<string, string>>> {
  return postMerchantTasks(
    "products",
    input.tasks.map((task) => ({
      keyword: task.keyword.slice(0, 700),
      location_code: input.locationCode,
      language_code: input.languageCode,
      depth: input.depth,
      tag: task.tag,
    })),
  );
}

/**
 * Posts one sellers task per Google product (up to `depth` sellers of that
 * exact product) and returns the task id per tag.
 */
export async function postShoppingSellersTasks(input: {
  tasks: Array<{ tag: string } & GoogleProductIds>;
  locationCode: number;
  languageCode: string;
  depth: number;
}): Promise<DataforseoApiResponse<Map<string, string>>> {
  return postMerchantTasks(
    "sellers",
    input.tasks.map((task) => ({
      // Google may leave any of them empty; all known ids go along.
      ...(task.googleProductId && { product_id: task.googleProductId }),
      ...(task.googleDataDocid && { data_docid: task.googleDataDocid }),
      ...(task.googleGid && { gid: task.googleGid }),
      location_code: input.locationCode,
      language_code: input.languageCode,
      depth: input.depth,
      tag: task.tag,
    })),
  );
}

/**
 * Posts tasks to one Merchant endpoint. Not retried on a 5xx, which does
 * not prove the post went unbilled.
 */
async function postMerchantTasks(
  endpoint: "products" | "sellers",
  tasks: Array<Record<string, unknown>>,
): Promise<DataforseoApiResponse<Map<string, string>>> {
  if (tasks.length === 0 || tasks.length > MAX_TASKS_PER_POST) {
    throw new AppError(
      "INTERNAL_ERROR",
      `task_post accepts 1-${MAX_TASKS_PER_POST} tasks, got ${tasks.length}`,
    );
  }
  const response = await dataforseoPost<
    DataforseoTaskLike & { id?: string; data?: Record<string, unknown> }
  >(`/v3/merchant/google/${endpoint}/task_post`, tasks, {
    maxServerErrorRetries: 0,
  });
  if (!response || response.status_code !== 20000) {
    throw failedResponseError(response, "DataForSEO task_post failed");
  }

  // Cost is summed over every entry, accepted or not, so anything DataForSEO
  // charged is metered.
  const taskIds = new Map<string, string>();
  let costUsd = 0;
  for (const entry of response.tasks ?? []) {
    costUsd += entry.cost ?? 0;
    const tag = entry.data?.tag;
    if (entry.status_code === 20100 && entry.id && typeof tag === "string") {
      taskIds.set(tag, entry.id);
    } else {
      console.warn(
        `dataforseo.task_post.rejected-entry (${entry.status_code}): ${entry.status_message}`,
      );
    }
  }
  const billing = {
    path: ["v3", "merchant", "google", endpoint, "task_post"],
    costUsd,
  };
  if (taskIds.size === 0) {
    const message =
      response.tasks?.[0]?.status_message || "DataForSEO created no tasks";
    throw new DataforseoChargedTaskError(
      message,
      billing,
      invalidFieldName(message) !== null,
    );
  }
  return { data: taskIds, billing };
}

const shoppingItemSchema = z.object({
  type: z.string().nullish(),
  title: z.string().nullish(),
  seller: z.string().nullish(),
  domain: z.string().nullish(),
  price: z.number().nullish(),
  old_price: z.number().nullish(),
  currency: z.string().nullish(),
  product_id: z.string().nullish(),
  data_docid: z.string().nullish(),
  gid: z.string().nullish(),
  // On search items the product's gid sits here, with its store count.
  stores_count_info: z.object({ gid: z.string().nullish() }).nullish(),
  shopping_url: z.string().nullish(),
  items: z.array(z.unknown()).nullish(),
});

type ShoppingOfferItem = {
  rank: number;
  title: string;
  seller: string | null;
  domain: string | null;
  price: number;
  oldPrice: number | null;
  currency: string | null;
  googleProductId: string | null;
  googleDataDocid: string | null;
  googleGid: string | null;
  shoppingUrl: string | null;
};

/**
 * The priced product listings of a Google Shopping SERP, in page order.
 * Carousels nest their products one level down; related searches and other
 * blocks carry no price and drop out.
 */
function parseShoppingItems(items: unknown[]): ShoppingOfferItem[] {
  const offers: ShoppingOfferItem[] = [];
  const visit = (raw: unknown) => {
    const parsed = shoppingItemSchema.safeParse(raw);
    if (!parsed.success) return;
    const item = parsed.data;
    item.items?.forEach(visit);
    if (item.price == null || item.price <= 0 || !item.title) return;
    offers.push({
      rank: offers.length + 1,
      title: item.title,
      seller: item.seller ?? null,
      domain: item.domain ?? null,
      price: item.price,
      oldPrice: item.old_price ?? null,
      currency: item.currency ?? null,
      googleProductId: item.product_id ?? null,
      googleDataDocid: item.data_docid ?? null,
      googleGid: item.gid ?? item.stores_count_info?.gid ?? null,
      shoppingUrl: item.shopping_url ?? null,
    });
  };
  items.forEach(visit);
  return offers;
}

type ShoppingTaskOutcome =
  | { status: "pending" }
  | { status: "failed"; message: string }
  | { status: "completed"; offers: ShoppingOfferItem[] };

async function fetchMerchantTaskResult(
  endpoint: "products" | "sellers",
  taskId: string,
  parse: (result: {
    items?: unknown[] | null;
    title?: unknown;
  }) => ShoppingOfferItem[],
): Promise<ShoppingTaskOutcome> {
  const response = await dataforseoGet<DataforseoItemsTask<unknown>>(
    `/v3/merchant/google/${endpoint}/task_get/advanced/${encodeURIComponent(taskId)}`,
  );
  const task = response?.tasks?.[0];
  if (!response || response.status_code !== 20000 || !task) {
    throw failedResponseError(response, "DataForSEO task_get failed");
  }
  if (isTaskInProgress(task)) return { status: "pending" };
  if (task.status_code !== 20000) {
    if (isNoResultsTask(task)) return { status: "completed", offers: [] };
    return {
      status: "failed",
      message:
        task.status_message || `DataForSEO task failed (${task.status_code})`,
    };
  }
  const result = task.result?.[0];
  return { status: "completed", offers: result ? parse(result) : [] };
}

const sellerItemSchema = z.object({
  type: z.string().nullish(),
  title: z.string().nullish(),
  seller_name: z.string().nullish(),
  domain: z.string().nullish(),
  url: z.string().nullish(),
  base_price: z.number().nullish(),
  total_price: z.number().nullish(),
  currency: z.string().nullish(),
  product_condition: z.string().nullish(),
});

/**
 * The sellers of one Google product: its price without shipping (the
 * total when no base price is given). Used or refurbished offers drop out.
 */
function parseSellerItems(result: {
  items?: unknown[] | null;
  title?: unknown;
}): ShoppingOfferItem[] {
  const productTitle = typeof result.title === "string" ? result.title : "";
  const offers: ShoppingOfferItem[] = [];
  for (const raw of result.items ?? []) {
    const parsed = sellerItemSchema.safeParse(raw);
    if (!parsed.success || parsed.data.type !== "shops_list") continue;
    const item = parsed.data;
    const condition = item.product_condition?.toLowerCase();
    if (condition && condition !== "new") continue;
    const price = item.base_price ?? item.total_price;
    if (price == null || price <= 0) continue;
    offers.push({
      rank: offers.length + 1,
      title: item.title || productTitle,
      seller: item.seller_name ?? null,
      domain: item.domain ?? null,
      price,
      oldPrice: null,
      currency: item.currency ?? null,
      googleProductId: null,
      googleDataDocid: null,
      googleGid: null,
      shoppingUrl: item.url ?? null,
    });
  }
  return offers;
}

/** Collects one queued sellers task. Not metered, like search results. */
export function fetchShoppingSellersTaskResult(taskId: string) {
  return fetchMerchantTaskResult("sellers", taskId, parseSellerItems);
}

/** Collects one queued search. Not metered: the task was charged at task_post. */
export function fetchShoppingProductTaskResult(taskId: string) {
  return fetchMerchantTaskResult("products", taskId, (result) =>
    parseShoppingItems(result.items ?? []),
  );
}
