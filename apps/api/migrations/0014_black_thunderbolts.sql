CREATE TABLE `recovery_code_rotations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`hashes_json` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`expires_at` text NOT NULL,
	`confirmed_at` text,
	`cancelled_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "recovery_code_rotations_hashes_json_valid" CHECK(json_valid("recovery_code_rotations"."hashes_json")),
	CONSTRAINT "recovery_code_rotations_expiry_after_creation" CHECK("recovery_code_rotations"."expires_at" > "recovery_code_rotations"."created_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_recovery_code_rotations_pending_user` ON `recovery_code_rotations` (`user_id`) WHERE "recovery_code_rotations"."confirmed_at" IS NULL AND "recovery_code_rotations"."cancelled_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_recovery_code_rotations_user` ON `recovery_code_rotations` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_recovery_code_rotations_expiry` ON `recovery_code_rotations` (`expires_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_auth_challenges` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`purpose` text,
	`challenge` text NOT NULL,
	`user_id` text,
	`user_handle` text,
	`expires_at` text NOT NULL,
	`consumed_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "auth_challenges_type" CHECK("__new_auth_challenges"."type" IN ('registration', 'authentication')),
	CONSTRAINT "auth_challenges_purpose" CHECK("__new_auth_challenges"."purpose" IS NULL OR "__new_auth_challenges"."purpose" IN ('setup', 'login', 'recovery_register_passkey', 'passkey_add', 'reauth')),
	CONSTRAINT "auth_challenges_expiry_after_creation" CHECK("__new_auth_challenges"."expires_at" > "__new_auth_challenges"."created_at")
);
--> statement-breakpoint
INSERT INTO `__new_auth_challenges`("id", "type", "purpose", "challenge", "user_id", "user_handle", "expires_at", "consumed_at", "created_at") SELECT "id", "type", "purpose", "challenge", "user_id", "user_handle", "expires_at", "consumed_at", "created_at" FROM `auth_challenges`;--> statement-breakpoint
DROP TABLE `auth_challenges`;--> statement-breakpoint
ALTER TABLE `__new_auth_challenges` RENAME TO `auth_challenges`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_auth_challenges_expiry` ON `auth_challenges` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_auth_challenges_user` ON `auth_challenges` (`user_id`);--> statement-breakpoint
CREATE TABLE `__new_audit_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`action` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text,
	`before_json` text,
	`after_json` text,
	`request_id` text,
	`ip_hash` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	CONSTRAINT "audit_log_action" CHECK("__new_audit_log"."action" IN ('create', 'update', 'delete', 'restore', 'login', 'logout', 'export', 'import', 'purge', 'setup', 'recovery', 'passkey_add', 'passkey_rename', 'passkey_remove', 'session_revoke', 'recovery_regenerate_prepare', 'recovery_regenerate_confirm', 'recovery_regenerate_cancel')),
	CONSTRAINT "audit_log_actor_type" CHECK("__new_audit_log"."actor_type" IN ('user', 'system', 'job', 'integration')),
	CONSTRAINT "audit_log_before_json_valid" CHECK("__new_audit_log"."before_json" IS NULL OR json_valid("__new_audit_log"."before_json")),
	CONSTRAINT "audit_log_after_json_valid" CHECK("__new_audit_log"."after_json" IS NULL OR json_valid("__new_audit_log"."after_json")),
	CONSTRAINT "audit_log_ip_hash_length" CHECK("__new_audit_log"."ip_hash" IS NULL OR length("__new_audit_log"."ip_hash") = 64)
);
--> statement-breakpoint
INSERT INTO `__new_audit_log`("id", "entity_type", "entity_id", "action", "actor_type", "actor_id", "before_json", "after_json", "request_id", "ip_hash", "created_at") SELECT "id", "entity_type", "entity_id", "action", "actor_type", "actor_id", "before_json", "after_json", "request_id", "ip_hash", "created_at" FROM `audit_log`;--> statement-breakpoint
DROP TABLE `audit_log`;--> statement-breakpoint
ALTER TABLE `__new_audit_log` RENAME TO `audit_log`;--> statement-breakpoint
CREATE INDEX `idx_audit_entity` ON `audit_log` (`entity_type`,`entity_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_audit_created` ON `audit_log` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_audit_request_entity` ON `audit_log` (`request_id`,`entity_type`,`entity_id`,`action`);--> statement-breakpoint
CREATE TRIGGER `audit_log_no_update`
BEFORE UPDATE ON `audit_log`
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;--> statement-breakpoint
CREATE TRIGGER `audit_log_no_delete`
BEFORE DELETE ON `audit_log`
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;--> statement-breakpoint
CREATE TRIGGER `audit_log_no_replace`
BEFORE INSERT ON `audit_log`
WHEN EXISTS (SELECT 1 FROM `audit_log` WHERE `id` = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;--> statement-breakpoint
ALTER TABLE `sessions` ADD `last_reauthenticated_at` text;