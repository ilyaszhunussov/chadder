ALTER TABLE "messages" ADD COLUMN "client_message_id" uuid;--> statement-breakpoint
CREATE INDEX "messages_client_message_id_idx" ON "messages" USING btree ("client_message_id");