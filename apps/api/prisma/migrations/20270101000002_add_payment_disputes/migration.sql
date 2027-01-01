-- Migration: add_payment_disputes
-- Payments that a buyer disputes at the bank (a chargeback). One row for each dispute of Stripe.
-- No foreign key to settlements: the event can come before the sale is booked.
CREATE TABLE `payment_disputes` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `stripe_dispute_id` VARCHAR(255) NOT NULL,
  `stripe_payment_intent_id` VARCHAR(255) NOT NULL,
  `amount_cents` BIGINT UNSIGNED NOT NULL,
  `currency` CHAR(3) NOT NULL,
  `reason` VARCHAR(60) NULL,
  `status` VARCHAR(40) NOT NULL,
  `evidence_due_by` TIMESTAMP(0) NULL,
  `last_event_at` TIMESTAMP(0) NULL,
  `created_at` TIMESTAMP(0) NULL,
  `updated_at` TIMESTAMP(0) NULL,

  UNIQUE INDEX `payment_disputes_stripe_dispute_id_key` (`stripe_dispute_id`),
  INDEX `payment_disputes_stripe_payment_intent_id_idx` (`stripe_payment_intent_id`),
  INDEX `payment_disputes_status_idx` (`status`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
