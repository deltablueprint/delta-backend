-- CreateTable
CREATE TABLE "lesson_attachments" (
    "lesson_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "lesson_attachments_pkey" PRIMARY KEY ("lesson_id","asset_id")
);

-- CreateTable
CREATE TABLE "course_investor_profiles" (
    "course_id" UUID NOT NULL,
    "investor_profile_id" UUID NOT NULL,

    CONSTRAINT "course_investor_profiles_pkey" PRIMARY KEY ("course_id","investor_profile_id")
);

-- CreateIndex
CREATE INDEX "lesson_attachments_asset_id_idx" ON "lesson_attachments"("asset_id");

-- CreateIndex
CREATE INDEX "course_investor_profiles_investor_profile_id_idx" ON "course_investor_profiles"("investor_profile_id");

-- AddForeignKey
ALTER TABLE "lesson_attachments" ADD CONSTRAINT "lesson_attachments_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lesson_attachments" ADD CONSTRAINT "lesson_attachments_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "course_investor_profiles" ADD CONSTRAINT "course_investor_profiles_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "course_investor_profiles" ADD CONSTRAINT "course_investor_profiles_investor_profile_id_fkey" FOREIGN KEY ("investor_profile_id") REFERENCES "investor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

