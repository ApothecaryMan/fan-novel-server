ALTER TABLE "comments" ADD COLUMN IF NOT EXISTS "client_id" varchar(64);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "comments_user_client_id_uq"
  ON "comments" ("user_id", "client_id")
  WHERE "client_id" IS NOT NULL;
