ALTER TABLE `shopping_lookups` ADD `stage` text;--> statement-breakpoint
ALTER TABLE `shopping_lookups` ADD `google_product_title` text;--> statement-breakpoint
ALTER TABLE `shopping_lookups` ADD `sellers_task_id` text;--> statement-breakpoint
ALTER TABLE `shopping_offers` ADD `google_data_docid` text;--> statement-breakpoint
ALTER TABLE `shopping_offers` ADD `google_gid` text;--> statement-breakpoint
ALTER TABLE `shopping_offers` ADD `source` text DEFAULT 'search' NOT NULL;