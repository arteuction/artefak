-- refresh_tokens: opaque refresh-token rotation for the NestJS auth module.
-- Laravel uses Sanctum and has no such table, so Prisma creates it.
CREATE TABLE `refresh_tokens` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT UNSIGNED NOT NULL,
  `token_hash` VARCHAR(255) NOT NULL,
  `expires_at` TIMESTAMP(0) NOT NULL,
  `revoked_at` TIMESTAMP(0) NULL,
  `created_at` TIMESTAMP(0) NULL,

  UNIQUE INDEX `refresh_tokens_token_hash_key` (`token_hash`),
  INDEX `refresh_tokens_user_id_idx` (`user_id`),
  INDEX `refresh_tokens_expires_at_idx` (`expires_at`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
