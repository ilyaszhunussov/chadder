CREATE TYPE "public"."delivery_mode" AS ENUM('dm', 'topics');--> statement-breakpoint
CREATE TYPE "public"."message_visibility" AS ENUM('public', 'internal');--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "delivery_mode" "delivery_mode" DEFAULT 'dm' NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "visibility" "message_visibility" DEFAULT 'public' NOT NULL;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "tg_topic_id" bigint;