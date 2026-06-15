-- NOTE: Brodie must run this migration manually: prisma migrate deploy

-- Add ECOA 30-day AAN deadline field
ALTER TABLE applications ADD COLUMN IF NOT EXISTS aan_deadline_at TIMESTAMPTZ;

-- Backfill for existing applications that are submitted/underwriting/decided
UPDATE applications
SET aan_deadline_at = submitted_at + INTERVAL '30 days'
WHERE aan_deadline_at IS NULL
  AND submitted_at IS NOT NULL;

-- Add no_offer to ApplicationStatus enum (if not already present)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumlabel = 'no_offer'
    AND enumtypid = 'public."ApplicationStatus"'::regtype
  ) THEN
    ALTER TYPE "ApplicationStatus" ADD VALUE 'no_offer';
  END IF;
END $$;

-- Partial index for pending outcome labels (replaces or complements the compound index)
CREATE INDEX CONCURRENTLY IF NOT EXISTS decision_events_unlabelled_idx
ON decision_events (created_at ASC)
WHERE outcome_status IS NULL;

-- Partial indexes for catalog hot path (reduce full-table scans on listEnabled queries)
CREATE INDEX CONCURRENTLY IF NOT EXISTS lender_products_enabled_partial_idx
ON lender_products (id, tier, brand)
WHERE enabled = true;

CREATE INDEX CONCURRENTLY IF NOT EXISTS lenders_enabled_partial_idx
ON lenders (id)
WHERE enabled = true;
