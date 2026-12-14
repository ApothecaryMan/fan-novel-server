ALTER TABLE "comments" DROP CONSTRAINT "comments_body_check";--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_body_check" CHECK (char_length("comments"."body") <= 2000);
