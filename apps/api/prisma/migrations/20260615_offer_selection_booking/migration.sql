-- Offer-selection → hard-pull → booking loop (ADR-0034).
--
-- The step where a consumer affirmatively selects ONE presented offer,
-- authorizes a HARD credit pull with the chosen lender, the lender books the
-- loan, and the application transitions offers_presented → funded.
--
-- Purely additive: two enum values on "ApplicationStatus", two new enums
-- (HardPullStatus, BookingStatus), and one CREATE TABLE (offer_selections)
-- with FKs + indexes. No ALTER/DROP/TRUNCATE of existing tables. Sorts after
-- 20260614_decision_event_ds_capture.
--
-- FCRA posture: the hard inquiry fires ONLY after consumer_authorization_at is
-- captured (explicit per-lender hard-pull authorization). A soft prequal pull
-- never reaches this table.
--
-- PII posture: offer_selections holds NO raw PII — only references
-- (application_id, offer_id), the authorization timestamp, the hard-pull +
-- booking statuses, the lender's opaque booking reference, and a bounded
-- failure CLASS string. The PII the hard pull needs is resolved behind the
-- vault provider inside the lender adapter at book() time, never stored here.
--
-- Tenant scoping: offer_selections carries a denormalized "merchant_id" for
-- RLS-readiness + dashboards, mirroring decision_records / decision_events.
-- (RLS DDL for the apps/api Postgres is owned by the partner-portal layer; the
-- Prisma migrations ship the tenant column, not the policy — consistent with
-- the other decision-engine tables.)

-- ── 1. New terminal/in-flight application statuses ──────────────────────────
-- `ADD VALUE IF NOT EXISTS` is idempotent on Postgres 12+. `booking` is the
-- in-flight state held for the hard pull + book() call; `funded` is the
-- terminal success state after the lender books the loan.
ALTER TYPE "ApplicationStatus" ADD VALUE IF NOT EXISTS 'booking';
ALTER TYPE "ApplicationStatus" ADD VALUE IF NOT EXISTS 'funded';

-- ── 2. Hard-pull + booking status enums ─────────────────────────────────────
CREATE TYPE "HardPullStatus" AS ENUM (
  'pending',
  'passed',
  'failed'
);

CREATE TYPE "BookingStatus" AS ENUM (
  'pending',
  'booked',
  'failed'
);

-- ── 3. offer_selections — one row per (selected) application ─────────────────
-- application_id UNIQUE: the TOCTOU transition (offers_presented → booking) is
-- the gate, so a double-submit can produce at most one selection. A retried
-- booking after a restored error reuses the same row (upsert on application_id).
-- offer_id UNIQUE: an Offer is selected at most once.
CREATE TABLE "offer_selections" (
  "id"                        UUID             NOT NULL DEFAULT gen_random_uuid(),
  "application_id"            UUID             NOT NULL,
  "offer_id"                  UUID             NOT NULL,
  -- Denormalized tenant scope (RLS-ready); NULL for consumer-direct apps.
  "merchant_id"               UUID,
  -- When the consumer affirmatively selected this offer.
  "selected_at"              TIMESTAMPTZ       NOT NULL DEFAULT now(),
  -- Explicit per-lender HARD-PULL authorization timestamp (FCRA). The hard
  -- inquiry MUST NOT fire unless this is set; NULL = no authorization captured.
  "consumer_authorization_at" TIMESTAMPTZ,
  "hard_pull_status"         "HardPullStatus"  NOT NULL DEFAULT 'pending',
  "booking_status"           "BookingStatus"   NOT NULL DEFAULT 'pending',
  -- The lender's booking id (loan/booking reference). NULL until booked.
  "lender_reference"         TEXT,
  -- Bounded failure CLASS (never a raw error string, never PII). NULL on success.
  "failure_reason"           TEXT,
  "created_at"               TIMESTAMPTZ       NOT NULL DEFAULT now(),
  "updated_at"               TIMESTAMPTZ       NOT NULL DEFAULT now(),

  CONSTRAINT "offer_selections_pkey"                 PRIMARY KEY ("id"),
  CONSTRAINT "offer_selections_application_id_key"   UNIQUE      ("application_id"),
  CONSTRAINT "offer_selections_offer_id_key"         UNIQUE      ("offer_id"),
  -- CASCADE with the application (consumer RTBF / purge drives this).
  CONSTRAINT "offer_selections_application_id_fkey"
    FOREIGN KEY ("application_id") REFERENCES "applications" ("id") ON DELETE CASCADE,
  -- RESTRICT on the offer: a booked selection must not have its referenced
  -- offer silently deleted — the booking audit chain needs the offer row.
  CONSTRAINT "offer_selections_offer_id_fkey"
    FOREIGN KEY ("offer_id") REFERENCES "offers" ("id") ON DELETE RESTRICT
);

CREATE INDEX "offer_selections_merchant_id_created_at_idx"
  ON "offer_selections" ("merchant_id", "created_at");

CREATE INDEX "offer_selections_booking_status_created_at_idx"
  ON "offer_selections" ("booking_status", "created_at");
