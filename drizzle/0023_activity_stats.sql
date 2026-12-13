CREATE TABLE "user_external_comments" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "user_external_comments_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"source_id" varchar(100) NOT NULL,
	"novel_id" varchar(100) NOT NULL,
	"client_event_id" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_novel_ratings" (
	"user_id" uuid NOT NULL,
	"source_id" varchar(100) NOT NULL,
	"novel_id" varchar(100) NOT NULL,
	"rating" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_novel_ratings_user_id_source_id_novel_id_pk" PRIMARY KEY("user_id","source_id","novel_id"),
	CONSTRAINT "user_novel_ratings_rating_check" CHECK ("user_novel_ratings"."rating" BETWEEN 1 AND 5)
);
--> statement-breakpoint
ALTER TABLE "user_external_comments" ADD CONSTRAINT "user_external_comments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_novel_ratings" ADD CONSTRAINT "user_novel_ratings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_external_comments_user_client_event_idx" ON "user_external_comments" USING btree ("user_id","client_event_id");--> statement-breakpoint
CREATE INDEX "user_external_comments_user_idx" ON "user_external_comments" USING btree ("user_id");