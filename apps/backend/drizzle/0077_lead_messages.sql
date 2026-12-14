CREATE TABLE `lead_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lead_id` integer NOT NULL,
	`side` integer NOT NULL,
	`root_id` integer,
	`author` text NOT NULL,
	`text` text NOT NULL,
	`created_at` text NOT NULL,
	`cards` text,
	`request_id` text,
	`delivery` text,
	`error` text,
	`host_session_id` integer,
	`prompt_id` text,
	`last_reply_id` integer,
	`last_reply_at` text,
	`last_reply_preview` text,
	`reply_count` integer DEFAULT 0 NOT NULL,
	`unread_count` integer DEFAULT 0 NOT NULL,
	`read_through_id` integer,
	FOREIGN KEY (`lead_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`lead_id`,`side`,`root_id`) REFERENCES `lead_messages`(`lead_id`,`side`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lead_message_lane_idx` ON `lead_messages` (`lead_id`,`side`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lead_message_request_idx` ON `lead_messages` (`lead_id`,`author`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lead_message_goal_idx` ON `lead_messages` (`lead_id`) WHERE "lead_messages"."request_id" is null;--> statement-breakpoint
CREATE INDEX `lead_message_page_idx` ON `lead_messages` (`lead_id`,`side`,`root_id`,`id`);--> statement-breakpoint
CREATE INDEX `lead_message_thread_idx` ON `lead_messages` (`lead_id`,`side`,`last_reply_id`) WHERE "lead_messages"."last_reply_id" is not null;--> statement-breakpoint
CREATE INDEX `lead_message_unread_idx` ON `lead_messages` (`lead_id`,`side`) WHERE "lead_messages"."unread_count" > 0;--> statement-breakpoint
CREATE INDEX `lead_message_delivery_idx` ON `lead_messages` (`lead_id`,`side`,`delivery`,`id`);--> statement-breakpoint
ALTER TABLE `orchestrator_turns` ADD `delivery` text;--> statement-breakpoint
ALTER TABLE `orchestrators` ADD `messages_read_through_id` integer;
--> statement-breakpoint
-- A background turn can publish before an existing Lead is first opened.
-- Give its original goal the first slot without replaying any native prompts.
INSERT INTO lead_messages (lead_id, side, author, text, created_at, delivery)
SELECT id, 0, 'user', goal, created_at, 'completed' FROM orchestrators;
