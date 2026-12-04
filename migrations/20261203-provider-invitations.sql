-- Durable email-bound provider invitations with outbox delivery state and single-use acceptance.
-- Additive and rerunnable.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.provider_invitations (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "email" varchar(320) NOT NULL,
  "destination" varchar(32) NOT NULL DEFAULT 'services',
  "requestedCategories" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "requestedServices" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "tokenHash" varchar(128) NOT NULL,
  "tokenCiphertext" text,
  "invitedBy" uuid NOT NULL,
  "deliveryStatus" varchar(16) NOT NULL DEFAULT 'queued',
  "attemptCount" integer NOT NULL DEFAULT 0,
  "lastError" text,
  "nextAttemptAt" timestamptz,
  "leaseUntil" timestamptz,
  "sentAt" timestamptz,
  "expiresAt" timestamptz NOT NULL,
  "acceptedAt" timestamptz,
  "acceptedByUserId" uuid,
  "revokedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_provider_invitations_token_hash"
  ON public.provider_invitations ("tokenHash");

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_provider_invitations_active_email"
  ON public.provider_invitations (LOWER("email"))
  WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL;

CREATE INDEX IF NOT EXISTS "IDX_provider_invitations_delivery_queue"
  ON public.provider_invitations ("deliveryStatus", "nextAttemptAt")
  WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL;

COMMIT;
