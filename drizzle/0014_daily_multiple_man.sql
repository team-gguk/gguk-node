DROP INDEX "users_fcm_token_active_unique";--> statement-breakpoint
ALTER TABLE "auth_sessions" ALTER COLUMN "rotated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "auth_sessions" ALTER COLUMN "rotated_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD COLUMN "fcm_token" text;--> statement-breakpoint
CREATE INDEX "auth_sessions_fcm_token_index" ON "auth_sessions" USING btree ("fcm_token");--> statement-breakpoint
-- 구버전 앱의 토큰을 계정마다 하나인 세션으로 옮긴다. (legacySessionId)
INSERT INTO "auth_sessions" ("id", "auth_uid", "fcm_token", "expires_at")
SELECT md5("auth_uid")::uuid, "auth_uid", "fcm_token", '9999-12-31T00:00:00Z' FROM "users"
WHERE "fcm_token" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "fcm_token";