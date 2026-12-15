-- One active payment session is allowed per work request. Do not rewrite
-- existing payment history automatically; reconcile any duplicate pending
-- records before deploying this migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "payments"
    WHERE "status" = 'PENDING'
    GROUP BY "requestId"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce one pending payment per request: duplicate pending payments exist';
  END IF;
END $$;

CREATE UNIQUE INDEX "payments_one_pending_per_request_key"
ON "payments" ("requestId")
WHERE "status" = 'PENDING';
