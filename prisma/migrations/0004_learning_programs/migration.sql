-- Leertrajecten: status zoals bij cursussen (nieuw is een concept), en indexen voor de koppeling met cursussen.
-- Cursussen: is_sequential om lessen in volgorde te laten afwerken (standaard vrij).
-- AlterTable
ALTER TABLE "courses" ADD COLUMN     "is_sequential" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "learning_programs" ADD COLUMN     "published_at" TIMESTAMP(3),
ADD COLUMN     "status" "CourseStatus" NOT NULL DEFAULT 'draft';

-- CreateIndex
CREATE INDEX "learning_programs_status_idx" ON "learning_programs"("status");

-- CreateIndex
CREATE INDEX "program_items_course_id_idx" ON "program_items"("course_id");

-- AddForeignKey
ALTER TABLE "program_items" ADD CONSTRAINT "program_items_unlock_after_item_id_fkey" FOREIGN KEY ("unlock_after_item_id") REFERENCES "program_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

