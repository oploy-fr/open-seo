# oploy-fr fork of OpenSEO

This fork adds **Shopping Prices** to OpenSEO: it compares a shop's own
product prices with the offers Google Shopping lists for the same products.

## What the fork adds

- Page `/p/$projectId/shopping` (nav: My Site → Shopping Prices).
- Catalogue import from a CSV or spreadsheet paste (French or English column
  names, see `src/shared/shopping-import.ts`).
- Direct catalogue sync from a PrestaShop shop through its Webservice
  (`src/server/lib/prestashop.ts`): set `PRESTASHOP_URL` and
  `PRESTASHOP_API_KEY` (read-only key, GET on products and categories), and
  optionally `PRESTASHOP_API_URL` to read the Webservice over the local network
  (through a proxy that sends the shop's Host header). The
  project whose domain matches the shop syncs before each check and with
  "Sync catalogue".
- Category exclusion: an excluded category leaves its whole subtree out of the
  checks.
- One DataForSEO Google Shopping search per product (`merchant/google/products`,
  standard queue, about $0.001 each), collected by the five-minute cron.
- Product matching: the search results are grouped into Google products,
  the title rules drop the ones that are another size, model or variant, and
  a model (OpenRouter, when configured) picks every one that is our product
  (`shoppingProductChoice.ts`; niche products often have one per shop). The
  cron then reads the sellers of the one most shops list under
  (`merchant/google/sellers`, about $0.001 per product). The picked offers
  and those sellers, one price per shop and none of another size, are the
  market price, whatever their own titles say. Checks run before
  this keep their title matching.
- Market median, gap per product, per brand, and the project competitors'
  prices.
- Manual, weekly or monthly checks.
- `.github/workflows/oploy-docker-image.yml` publishes
  `ghcr.io/oploy-fr/open-seo` (single-container image) on every push to main.

Fork-only files: `src/**/shopping*`, `src/db/**/shopping.schema.ts`,
`src/server/lib/dataforseo/merchant.ts`, `src/server/lib/prestashop.ts`, the
shopping migrations (sqlite `0063`–`0065`, pg `0041`–`0043`)
and this file. Shared files touched: the schema barrels, `server.ts` (cron),
`navigation/items.ts`, the DataForSEO client and pricing, billing credit
features, `routeTree.gen.ts`.

## Syncing with upstream

Merge `every-app/open-seo` main into this fork's main. When upstream adds
migrations with the same numbers, renumber the shopping migrations after
theirs (rename the files, fix the `tag` and `idx` in `drizzle/*/meta/_journal.json`)
or regenerate them with `pnpm db:generate` after dropping ours.
