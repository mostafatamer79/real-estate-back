BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE management_packages
  ADD COLUMN IF NOT EXISTS "isFree" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "durationDays" integer CHECK ("durationDays" BETWEEN 1 AND 36500);
ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS "durationDays" integer CHECK ("durationDays" BETWEEN 1 AND 36500),
  ALTER COLUMN "paymentMethod" DROP NOT NULL;
COMMIT;
