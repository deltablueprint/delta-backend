-- Betalen per jaar, kwartaal of maand
CREATE TYPE "PaymentPlan" AS ENUM ('year', 'quarter', 'month');
ALTER TABLE "products" ADD COLUMN "installments_allowed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "orders" ADD COLUMN "payment_plan" "PaymentPlan";
