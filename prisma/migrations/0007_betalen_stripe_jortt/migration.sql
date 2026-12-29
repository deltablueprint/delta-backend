-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('paid', 'refunded');

-- CreateEnum
CREATE TYPE "JorttStatus" AS ENUM ('pending', 'synced', 'failed', 'skipped');

-- AlterEnum
ALTER TYPE "EnrollmentTargetType" ADD VALUE 'software';

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "access_days" INTEGER,
ADD COLUMN     "vat_percent" INTEGER NOT NULL DEFAULT 21;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "jortt_customer_id" TEXT,
ADD COLUMN     "stripe_customer_id" TEXT;

-- CreateTable
CREATE TABLE "software" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "software_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "product_id" UUID,
    "product_name" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'paid',
    "amount_excl_vat_cents" INTEGER NOT NULL,
    "vat_cents" INTEGER NOT NULL,
    "amount_incl_vat_cents" INTEGER NOT NULL,
    "vat_percent" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EUR',
    "paid_at" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3),
    "stripe_checkout_session_id" TEXT,
    "stripe_invoice_id" TEXT,
    "stripe_subscription_id" TEXT,
    "jortt_status" "JorttStatus" NOT NULL DEFAULT 'pending',
    "jortt_invoice_id" TEXT,
    "jortt_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "software_code_key" ON "software"("code");

-- CreateIndex
CREATE UNIQUE INDEX "orders_stripe_checkout_session_id_key" ON "orders"("stripe_checkout_session_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_stripe_invoice_id_key" ON "orders"("stripe_invoice_id");

-- CreateIndex
CREATE INDEX "orders_user_id_idx" ON "orders"("user_id");

-- CreateIndex
CREATE INDEX "orders_stripe_subscription_id_idx" ON "orders"("stripe_subscription_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_stripe_customer_id_key" ON "users"("stripe_customer_id");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Wave Trade als eerste softwarepakket.
INSERT INTO "software" ("id", "code", "name", "url") VALUES (gen_random_uuid(), 'wave-trade', 'Wave Trade software', 'https://app.deltablueprint.nl');
