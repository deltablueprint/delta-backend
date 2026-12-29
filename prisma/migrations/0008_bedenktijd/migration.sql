-- Afstand van de bedenktijd bij het afrekenen.
ALTER TABLE "orders" ADD COLUMN "withdrawal_waived_at" TIMESTAMP(3);
