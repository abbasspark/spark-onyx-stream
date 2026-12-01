-- CreateTable
CREATE TABLE "viewer_passkeys" (
    "id" UUID NOT NULL,
    "viewerId" UUID NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKey" BYTEA NOT NULL,
    "counter" INTEGER NOT NULL DEFAULT 0,
    "transports" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "deviceType" TEXT NOT NULL,
    "backedUp" BOOLEAN NOT NULL DEFAULT false,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "viewer_passkeys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "viewer_passkeys_credentialId_key" ON "viewer_passkeys"("credentialId");

-- CreateIndex
CREATE INDEX "viewer_passkeys_viewerId_idx" ON "viewer_passkeys"("viewerId");

-- AddForeignKey
ALTER TABLE "viewer_passkeys" ADD CONSTRAINT "viewer_passkeys_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
