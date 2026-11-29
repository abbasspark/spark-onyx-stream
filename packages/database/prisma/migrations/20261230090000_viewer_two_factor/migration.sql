-- AlterTable
ALTER TABLE "viewers" ADD COLUMN     "totpEnabledAt" TIMESTAMP(3),
ADD COLUMN     "totpLastStep" INTEGER,
ADD COLUMN     "totpSecret" TEXT;

-- CreateTable
CREATE TABLE "viewer_recovery_codes" (
    "id" UUID NOT NULL,
    "viewerId" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "viewer_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "viewer_recovery_codes_codeHash_key" ON "viewer_recovery_codes"("codeHash");

-- CreateIndex
CREATE INDEX "viewer_recovery_codes_viewerId_idx" ON "viewer_recovery_codes"("viewerId");

-- AddForeignKey
ALTER TABLE "viewer_recovery_codes" ADD CONSTRAINT "viewer_recovery_codes_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
