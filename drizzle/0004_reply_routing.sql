CREATE TABLE "dm_messages" (
	"tg_chat_id" bigint NOT NULL,
	"tg_message_id" bigint NOT NULL,
	"conversation_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dm_messages_tg_chat_id_tg_message_id_pk" PRIMARY KEY("tg_chat_id","tg_message_id")
);
--> statement-breakpoint
CREATE TABLE "pending_dms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"tg_message_id" bigint NOT NULL,
	"text" text,
	"tg_file_id" text,
	"file_kind" text,
	"file_name" text,
	"mime_type" text,
	"file_size" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dm_messages" ADD CONSTRAINT "dm_messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_dms" ADD CONSTRAINT "pending_dms_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE cascade ON UPDATE no action;