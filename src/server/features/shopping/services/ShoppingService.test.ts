import { readFileSync } from "node:fs";
import type { Client, InValue } from "@libsql/client";
import type * as Ai from "ai";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import { runScheduledShopping } from "./scheduledShopping";
import { ShoppingService } from "./ShoppingService";
import { ShoppingStatus } from "@/shared/shopping";

const mocks = vi.hoisted(() => ({
  client: null as Client | null,
  database: null as LibSQLDatabase | null,
  taskPost: vi.fn(),
  taskResult: vi.fn(),
  sellersPost: vi.fn(),
  sellersResult: vi.fn(),
  openRouter: null as object | null,
  generateText: vi.fn(),
}));

vi.mock("@/db", async () => {
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  mocks.client = createClient({ url: "file::memory:" });
  mocks.database = drizzle(mocks.client);
  return { db: mocks.database };
});
vi.mock("@/db/runBatch", () => ({
  DB_BATCH_SIZE: 100,
  runBatch: async (
    build: (
      tx: Pick<LibSQLDatabase, "insert" | "update" | "delete">,
    ) => { toSQL: () => { sql: string; params: InValue[] } }[],
  ) => {
    if (!mocks.database || !mocks.client)
      throw new Error("Database not initialized");
    await mocks.client.batch(
      build(mocks.database).map((query) => {
        const { sql, params } = query.toSQL();
        return { sql, args: params };
      }),
      "write",
    );
  },
}));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/server/lib/dataforseo", () => ({
  MAX_TASKS_PER_POST: 100,
  createDataforseoClient: () => ({
    merchant: {
      shoppingTaskPost: mocks.taskPost,
      shoppingSellersTaskPost: mocks.sellersPost,
    },
  }),
  fetchShoppingProductTaskResult: mocks.taskResult,
  fetchShoppingSellersTaskResult: mocks.sellersResult,
}));
vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: async () => false,
  getOptionalEnvValue: async (name: string) => process.env[name],
  getWorkersEnv: async () => ({}),
}));
// No OpenRouter key unless a test sets one: the title rules pick the
// Google product.
vi.mock("@/server/lib/openrouter", () => ({
  getOpenRouterAccess: () => mocks.openRouter,
  buildChatAgentModel: () => null,
}));
vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof Ai>()),
  generateText: mocks.generateText,
}));
vi.mock("@/server/lib/chatAgent", () => ({}));
vi.mock("@/server/billing/researchSpend", () => ({}));
vi.mock("@/server/billing/subscription", () => ({}));

const project = {
  id: "project-a",
  name: "Créati'Récif",
  domain: "creati-recif.com",
  locationCode: 2250,
  languageCode: "fr",
};
const customer = {
  organizationId: "org-a",
  userId: "user-a",
  userEmail: "test@example.com",
};
const foundation = {
  sku: "12",
  title: "Foundation A 500ml",
  brand: "Red Sea",
  price: 22,
  currency: "EUR",
};
const offer = (
  rank: number,
  title: string,
  seller: string,
  price: number,
  googleGid: string | null = null,
) => ({
  rank,
  title,
  seller,
  domain: null,
  price,
  oldPrice: null,
  currency: "EUR",
  googleProductId: null,
  googleDataDocid: null,
  googleGid,
  shoppingUrl: null,
});
// A multilingual Webservice field.
const name = (value: string) => [{ id: "1", value }];
const client = mocks.client;
if (!client) throw new Error("Database not initialized");

beforeAll(async () => {
  await client.executeMultiple(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE projects (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, name TEXT NOT NULL, domain TEXT, location_code INTEGER NOT NULL, language_code TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '', archived_at TEXT, ai_research_keywords TEXT, indexnow_key TEXT);
    CREATE TABLE project_competitors (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, domain TEXT NOT NULL, name TEXT, notes TEXT, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
    ${readFileSync("drizzle/sqlite/0063_shopping_prices.sql", "utf8")}
    ${readFileSync("drizzle/sqlite/0064_shopping_categories.sql", "utf8")};
    ${readFileSync("drizzle/sqlite/0065_shopping_google_sellers.sql", "utf8")};
  `);
});
afterAll(() => client.close());
afterEach(() => {
  mocks.openRouter = null;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await client.executeMultiple(`
    DELETE FROM shopping_products; DELETE FROM shopping_categories; DELETE FROM project_competitors; DELETE FROM projects;
    INSERT INTO projects (id, organization_id, name, domain, location_code, language_code) VALUES ('project-a', 'org-a', 'Créati''Récif', 'creati-recif.com', 2250, 'fr');
    INSERT INTO project_competitors VALUES ('c1', 'project-a', 'recifathome.com', 'Récif at Home', NULL, '2026-10-27', 'user');
  `);
  mocks.taskPost.mockImplementation(
    async (input: { tasks: { tag: string }[] }) =>
      new Map(input.tasks.map((task) => [task.tag, `task-${task.tag}`])),
  );
  mocks.sellersPost.mockImplementation(
    async (input: { tasks: { tag: string }[] }) =>
      new Map(input.tasks.map((task) => [task.tag, `sellers-${task.tag}`])),
  );
});

describe("ShoppingService", () => {
  it("compares our price with the sellers of the Google product that is ours", async () => {
    await ShoppingService.importProducts(project.id, {
      projectId: project.id,
      products: [{ ...foundation, gtin: null, category: null, url: null }],
      archiveMissing: true,
    });
    const check = await ShoppingService.startCheck(project, customer);
    expect(mocks.taskPost).toHaveBeenCalledWith(
      expect.objectContaining({
        tasks: [
          expect.objectContaining({ keyword: "Red Sea Foundation A 500ml" }),
        ],
        locationCode: 2250,
      }),
    );
    mocks.taskResult.mockResolvedValue({
      status: "completed",
      offers: [
        offer(1, "Red Sea Foundation A 1L", "Masterfisch", 35, "g-1l"),
        offer(2, "Red Sea Foundation A 500 ml", "Récif at Home", 19, "g-500"),
        offer(3, "Red Sea Foundation A 500ml", "Créati'Récif", 22, "g-500"),
        // Another shop's own Google product of the same item.
        offer(4, "Red Sea Foundation A 500ml", "Récif Alpes", 23, "g-alpes"),
      ],
    });
    // Reading the page collects the search; only the cron picks the product.
    await ShoppingService.getOverview(project);
    expect(mocks.sellersPost).not.toHaveBeenCalled();

    await runScheduledShopping();
    expect(mocks.sellersPost).toHaveBeenCalledWith(
      expect.objectContaining({
        tasks: [expect.objectContaining({ googleGid: "g-500" })],
      }),
    );
    // Sellers count whatever their own titles say, unless they state
    // another size.
    mocks.sellersResult.mockResolvedValue({
      status: "completed",
      offers: [
        offer(1, "Foundation A", "Récif at Home", 19),
        offer(2, "RS Foundation-A Calcium", "Masterfisch", 21),
        offer(4, "Red Sea Foundation A 1 L", "Aquaplante", 35),
        // No size stated, and priced like another size.
        offer(5, "Aquadistri", "Aquadistri", 9),
        offer(3, "Red Sea Foundation A 500ml", "Créati'Récif", 22),
      ],
    });

    const overview = await ShoppingService.getOverview(project);

    expect(overview.activeCheck).toBeNull();
    expect(overview.shownCheck).toMatchObject({
      id: check.id,
      status: ShoppingStatus.Completed,
    });
    // Our own listing and the 1 L product stay out of the market price;
    // Récif at Home counts once.
    expect(overview.rows[0]).toMatchObject({
      googleProductTitle: "Red Sea Foundation A 500 ml",
      confidence: "match",
      market: { offers: 3, median: 21 },
      ourListingPrice: 22,
      competitors: [{ domain: "recifathome.com", price: 19 }],
    });
    expect(overview.brands).toEqual([
      expect.objectContaining({ key: "Red Sea", compared: 1, aligned: 1 }),
    ]);
  });

  it("leaves out the sellers of a Google product that stands for several of our sizes", async () => {
    const base = { gtin: null, category: null, url: null };
    await ShoppingService.importProducts(project.id, {
      projectId: project.id,
      products: [
        {
          ...foundation,
          ...base,
          sku: "10",
          title: "Pro Bio S 10ml",
          price: 7.9,
        },
        {
          ...foundation,
          ...base,
          sku: "50",
          title: "Pro Bio S 50ml",
          price: 20.9,
        },
      ],
      archiveMissing: true,
    });
    await ShoppingService.startCheck(project, customer);
    // Google lists both sizes as one product.
    mocks.taskResult.mockResolvedValue({
      status: "completed",
      offers: [
        offer(1, "Red Sea Pro Bio S", "Récif at Home", 7.9, "g-bio"),
        offer(2, "Red Sea Pro Bio S 50ml", "Masterfisch", 19.5, "g-bio"),
        offer(3, "Red Sea Pro Bio S 10ml", "Aquaplante", 7.5, "g-bio"),
      ],
    });
    await ShoppingService.getOverview(project);
    mocks.openRouter = {};
    mocks.generateText.mockImplementation(
      async ({ prompt }: { prompt: string }) => ({
        output: {
          choices: z
            .array(z.object({ key: z.string() }))
            .parse(JSON.parse(prompt))
            .map(({ key }) => ({ key, picks: [1] })),
        },
      }),
    );
    await runScheduledShopping();
    // Its sellers name no size.
    mocks.sellersResult.mockResolvedValue({
      status: "completed",
      offers: [
        offer(1, "Récif at Home", "Récif at Home", 7.9),
        offer(2, "Aquaplante", "Aquaplante", 7.5),
        offer(3, "Masterfisch", "Masterfisch", 19.5),
      ],
    });

    const { rows } = await ShoppingService.getOverview(project);

    // Only shop listings of each size count: those naming it, and the
    // unsized one priced like the 10 ml.
    const bySku = Object.fromEntries(rows.map((row) => [row.sku, row]));
    expect(bySku["50"]).toMatchObject({ market: { offers: 1, median: 19.5 } });
    expect(bySku["10"]).toMatchObject({ market: { offers: 2, median: 7.7 } });
  });

  it("updates known products and stops tracking the ones a new import drops", async () => {
    const base = { gtin: null, category: null, url: null };
    await ShoppingService.importProducts(project.id, {
      projectId: project.id,
      products: [
        { ...foundation, ...base },
        { ...foundation, ...base, sku: "13", title: "Foundation B 500ml" },
      ],
      archiveMissing: true,
    });
    expect(
      await ShoppingService.importProducts(project.id, {
        projectId: project.id,
        products: [{ ...foundation, ...base, price: 24 }],
        archiveMissing: true,
      }),
    ).toEqual({ added: 0, updated: 1, archived: 1 });
    const overview = await ShoppingService.getOverview(project);
    expect(overview.rows).toMatchObject([{ sku: "12", ourPrice: 24 }]);
  });

  it("syncs the shop catalogue and leaves excluded subtrees out of checks", async () => {
    vi.stubEnv("PRESTASHOP_URL", "https://www.creati-recif.com/");
    vi.stubEnv("PRESTASHOP_API_KEY", "test-key");
    const pages: Record<string, unknown> = {
      categories: {
        categories: [
          { id: 2, id_parent: 1, name: name("Accueil") },
          { id: 10, id_parent: 2, name: name("Matériel") },
          { id: 245, id_parent: 2, name: name("Vivant") },
          { id: 246, id_parent: 245, name: name("Poissons") },
        ],
      },
      products: {
        products: [
          {
            id: 12,
            name: name("Foundation A 500ml"),
            manufacturer_name: "Red Sea",
            id_category_default: "10",
            link_rewrite: name("foundation-a"),
            price_ttc: "22.9",
          },
          {
            id: 40,
            name: name("Poisson clown"),
            manufacturer_name: false,
            id_category_default: "246",
            link_rewrite: name("poisson-clown"),
            price_ttc: "19.9",
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const resource = new URL(url).searchParams.get("url") ?? "";
        return Response.json(pages[resource]);
      }),
    );

    await ShoppingService.syncCatalog(project);
    const overview = await ShoppingService.getOverview(project);
    expect(overview.rows).toMatchObject([
      {
        sku: "12",
        brand: "Red Sea",
        category: "Matériel",
        ourPrice: 22.9,
        url: "https://www.creati-recif.com/12-foundation-a.html",
      },
      { sku: "40", brand: null },
    ]);
    const vivant = overview.categories.find((c) => c.externalId === "245");
    await ShoppingService.setCategoryExcluded(project.id, vivant!.id, true);

    await ShoppingService.startCheck(project, customer);
    expect(mocks.taskPost).toHaveBeenCalledWith(
      expect.objectContaining({
        tasks: [
          expect.objectContaining({ keyword: "Red Sea Foundation A 500ml" }),
        ],
      }),
    );
    expect(
      (await ShoppingService.getOverview(project)).catalog.excludedProducts,
    ).toBe(1);
  });
});
