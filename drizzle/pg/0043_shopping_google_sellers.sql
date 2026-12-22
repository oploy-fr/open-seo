ALTER TABLE "shopping_lookups" ADD COLUMN "stage" text;--> statement-breakpoint
ALTER TABLE "shopping_lookups" ADD COLUMN "google_product_title" text;--> statement-breakpoint
ALTER TABLE "shopping_lookups" ADD COLUMN "sellers_task_id" text;--> statement-breakpoint
ALTER TABLE "shopping_offers" ADD COLUMN "google_data_docid" text;--> statement-breakpoint
ALTER TABLE "shopping_offers" ADD COLUMN "google_gid" text;--> statement-breakpoint
ALTER TABLE "shopping_offers" ADD COLUMN "source" text DEFAULT 'search' NOT NULL;