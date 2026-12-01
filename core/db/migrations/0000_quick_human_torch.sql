CREATE TABLE `audit` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text,
	`actor_name` text NOT NULL,
	`action` text NOT NULL,
	`result` text NOT NULL,
	`reason` text,
	`to_kind` text,
	`to_value` text,
	`message_id` text,
	`text` text,
	`client_address` text,
	`detail` text
);
--> statement-breakpoint
CREATE INDEX `audit_at_idx` ON `audit` (`at`);--> statement-breakpoint
CREATE INDEX `audit_actor_at_idx` ON `audit` (`actor_id`,`at`);--> statement-breakpoint
CREATE TABLE `caller_recipients` (
	`caller_id` text NOT NULL,
	`kind` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`caller_id`, `kind`, `value`),
	FOREIGN KEY (`caller_id`) REFERENCES `callers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `callers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`key_hash` text,
	`permissions` text NOT NULL,
	`anyone` integer DEFAULT 0 NOT NULL,
	`rate_per_minute` integer NOT NULL,
	`daily_cap` integer NOT NULL,
	`max_length` integer NOT NULL,
	`prefix` text,
	`expires_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `callers_name_unique` ON `callers` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `callers_key_hash_unique` ON `callers` (`key_hash`);--> statement-breakpoint
CREATE TABLE `idempotency_keys` (
	`caller_id` text NOT NULL,
	`key` text NOT NULL,
	`body_hash` text NOT NULL,
	`message_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`caller_id`, `key`),
	FOREIGN KEY (`caller_id`) REFERENCES `callers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`caller_id` text NOT NULL,
	`to_kind` text NOT NULL,
	`to_value` text NOT NULL,
	`text` text NOT NULL,
	`status` text NOT NULL,
	`failure_reason` text,
	`temp_id` text NOT NULL,
	`backend_guid` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`accepted_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`first_attempt_at` integer,
	`claimed_at` integer,
	`sent_at` integer,
	`last_error` text,
	FOREIGN KEY (`caller_id`) REFERENCES `callers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_temp_id_unique` ON `messages` (`temp_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `messages_backend_guid_unique` ON `messages` (`backend_guid`);--> statement-breakpoint
CREATE INDEX `messages_status_next_attempt_idx` ON `messages` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `messages_caller_accepted_idx` ON `messages` (`caller_id`,`accepted_at`);--> statement-breakpoint
CREATE INDEX `messages_to_accepted_idx` ON `messages` (`to_kind`,`to_value`,`accepted_at`);--> statement-breakpoint
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit entries cannot be changed'); END;
