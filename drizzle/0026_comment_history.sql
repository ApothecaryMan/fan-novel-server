CREATE TABLE "comment_history" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "comment_history_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"comment_id" bigint NOT NULL,
	"actor_user_id" uuid,
	"action" varchar(32) NOT NULL,
	"previous_body" text,
	"new_body" text,
	"media_kind" varchar(16),
	"media_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "comment_history" ADD CONSTRAINT "comment_history_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comment_history_comment_created_idx" ON "comment_history" USING btree ("comment_id","created_at","id");