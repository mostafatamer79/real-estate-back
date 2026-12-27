BEGIN;
LOCK TABLE customer_service_feedback IN ACCESS EXCLUSIVE MODE;
ALTER TABLE customer_service_feedback
  ADD COLUMN "registrationNumber" bigint UNIQUE,
  ADD COLUMN "complaintNumber" bigint UNIQUE,
  ADD COLUMN "closureNumber" bigint UNIQUE,
  ADD COLUMN "closedAt" timestamptz;

-- Submission and entry in the admin inbox occur in the same insert (createdAt).
-- Do not invent closure timestamps for historical records.
WITH ranked AS (
  SELECT id, row_number() OVER (ORDER BY "createdAt", id) AS registration,
    count(*) FILTER (WHERE type='complaint') OVER (ORDER BY "createdAt", id) AS complaint,
    count(*) FILTER (WHERE status='resolved') OVER (ORDER BY "updatedAt", id) AS closure
  FROM customer_service_feedback
)
UPDATE customer_service_feedback f SET
  "registrationNumber"=r.registration,
  "complaintNumber"=CASE WHEN type='complaint' THEN r.complaint END,
  "closureNumber"=CASE WHEN status='resolved' THEN r.closure END
FROM ranked r WHERE f.id=r.id;

ALTER TABLE customer_service_feedback ALTER COLUMN "registrationNumber" SET NOT NULL;
CREATE TABLE feedback_register (
  singleton boolean PRIMARY KEY CHECK (singleton),
  registrations bigint NOT NULL,
  complaints bigint NOT NULL,
  closures bigint NOT NULL
);
INSERT INTO feedback_register
SELECT true, count(*), count("complaintNumber"), count("closureNumber")
FROM customer_service_feedback;
COMMIT;
