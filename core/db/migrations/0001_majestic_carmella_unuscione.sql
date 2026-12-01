CREATE TABLE `events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`occurred_at` integer NOT NULL,
	`chat_kind` text,
	`chat_value` text,
	`sender` text,
	`backend_guid` text,
	`target_guid` text,
	`tapback` text,
	`removed` integer DEFAULT 0 NOT NULL,
	`message_id` text,
	`caller_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_kind_backend_guid_unique` ON `events` (`kind`,`backend_guid`);--> statement-breakpoint
CREATE UNIQUE INDEX `events_kind_message_id_unique` ON `events` (`kind`,`message_id`) WHERE "events"."kind" IN ('delivered','read');--> statement-breakpoint
CREATE INDEX `events_chat_seq_idx` ON `events` (`chat_kind`,`chat_value`,`seq`);--> statement-breakpoint
CREATE TABLE `meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `callers` ADD `events_cursor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `delivered_at` integer;--> statement-breakpoint
ALTER TABLE `messages` ADD `read_at` integer;