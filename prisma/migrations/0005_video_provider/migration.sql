-- Videoprovider (Bunny Stream): verwerkingsstatus van geüploade video's, en opzoeken per provider-id voor de webhook.
-- CreateEnum
CREATE TYPE "VideoProcessingStatus" AS ENUM ('uploading', 'processing', 'ready', 'failed');

-- AlterTable
ALTER TABLE "assets" ADD COLUMN     "processing_status" "VideoProcessingStatus";

-- CreateIndex
CREATE INDEX "assets_provider_provider_id_idx" ON "assets"("provider", "provider_id");
