-- Migration: add_direct_sale_deliveries
-- Where a work goes that was sold at a fixed price or by an offer, and how it was sent. The same fields as auction_fulfillments.
CREATE TABLE `direct_sale_deliveries` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `sell_now_offer_id` BIGINT UNSIGNED NOT NULL,
  `shipping_name` VARCHAR(200) NOT NULL,
  `shipping_line1` VARCHAR(255) NOT NULL,
  `shipping_line2` VARCHAR(255) NULL,
  `shipping_city` VARCHAR(100) NOT NULL,
  `shipping_postal_code` VARCHAR(20) NOT NULL,
  `shipping_country` CHAR(2) NOT NULL,
  `carrier` VARCHAR(100) NULL,
  `tracking_number` VARCHAR(200) NULL,
  `shipped_at` TIMESTAMP(0) NULL,
  `delivered_at` TIMESTAMP(0) NULL,
  `notes` TEXT NULL,
  `created_at` TIMESTAMP(0) NULL,
  `updated_at` TIMESTAMP(0) NULL,

  UNIQUE INDEX `direct_sale_deliveries_sell_now_offer_id_key` (`sell_now_offer_id`),
  PRIMARY KEY (`id`),
  CONSTRAINT `direct_sale_deliveries_sell_now_offer_id_fkey` FOREIGN KEY (`sell_now_offer_id`) REFERENCES `sell_now_offers` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
