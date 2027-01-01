-- Migration: add_list_indexes
-- Lists and checks that read a whole table when it is large. Measured with scripts/large-database.mjs.
-- InnoDB adds an index without stopping reads and writes.

-- The newest works: the first page of the website.
CREATE INDEX `artworks_deleted_at_created_at_index` ON `artworks` (`deleted_at`, `created_at`);

-- The newest lots that the public can see. Most lots are sold or unsold after some years.
CREATE INDEX `art_lots_status_created_at_index` ON `art_lots` (`status`, `created_at`);

-- Failed events of Stripe, counted every 5 minutes. Each row holds the whole event, and none is ever deleted.
CREATE INDEX `webhook_events_status_updated_at_index` ON `webhook_events` (`status`, `updated_at`);
