ALTER TABLE "workspaces" ADD COLUMN "session_secret" text NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "last_conversation_number" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_one_open_per_visitor" ON "conversations" USING btree ("visitor_id") WHERE "conversations"."status" <> 'finished';