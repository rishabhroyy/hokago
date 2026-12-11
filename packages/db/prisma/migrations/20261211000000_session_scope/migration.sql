-- Scoped sessions for the Jellyfin compatibility layer (apps/jellyfin).
-- scope = 'jellyfin' marks a restricted, non-rotating, profile-bound token;
-- null keeps every existing session a normal full session.
ALTER TABLE "sessions" ADD COLUMN "scope" TEXT;
ALTER TABLE "sessions" ADD COLUMN "profileId" UUID;

-- CreateIndex
CREATE INDEX "sessions_profileId_idx" ON "sessions"("profileId");

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
