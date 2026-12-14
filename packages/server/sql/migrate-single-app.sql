-- Run on a dedicated migration connection as the owner of the legacy
-- tables, with permission to SET ROLE to the destination. Buffer writes,
-- drain all workers and verify single-app ownership before setting BOTH:
-- SET onesub.migrate_to = 'alpha';
-- SET onesub.confirm_single_app = 'alpha';
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
DECLARE target text := current_setting('onesub.migrate_to');
BEGIN
  IF target !~ '^[a-z][a-z0-9_]{0,47}$'
     OR target IS DISTINCT FROM current_setting('onesub.confirm_single_app') THEN
    RAISE EXCEPTION 'Confirm single-app ownership before importing';
  END IF;
END $$;

-- Readers continue to see the legacy tables. Never copy pending jobs to
-- two live workers. Failed attempts roll back without changing the source.
LOCK TABLE public.onesub_subscriptions, public.onesub_purchases, public.onesub_google_jobs IN SHARE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.onesub_google_jobs) THEN
    RAISE EXCEPTION 'Drain Google jobs first';
  END IF;
END $$;
CREATE TEMP TABLE source_subs ON COMMIT DROP AS
  SELECT original_transaction_id, user_id, product_id, platform, status, expires_at, purchased_at,
    will_renew, linked_purchase_token, auto_resume_time, state_as_of, grace_period_expires_at, updated_at
  FROM public.onesub_subscriptions;
CREATE TEMP TABLE source_purchases ON COMMIT DROP AS
  SELECT transaction_id, user_id, product_id, platform, type, quantity, purchased_at, created_at
  FROM public.onesub_purchases;
DO $$
DECLARE login text := 'onesub_app_' || current_setting('onesub.migrate_to');
BEGIN
  EXECUTE format('GRANT SELECT ON pg_temp.source_subs, pg_temp.source_purchases TO %I', login);
  EXECUTE format('SET LOCAL ROLE %I', login);
END $$;
DO $$
BEGIN
  IF NOT row_security_active('onesub_mt.onesub_subscriptions')
    OR NOT row_security_active('onesub_mt.onesub_purchases')
    OR NOT row_security_active('onesub_mt.onesub_google_jobs')
    OR EXISTS (SELECT 1 FROM onesub_mt.onesub_subscriptions)
    OR EXISTS (SELECT 1 FROM onesub_mt.onesub_purchases)
    OR EXISTS (SELECT 1 FROM onesub_mt.onesub_google_jobs) THEN
    RAISE EXCEPTION 'Requires active RLS and an empty destination';
  END IF;
END $$;
INSERT INTO onesub_mt.onesub_subscriptions
  (original_transaction_id, user_id, product_id, platform, status, expires_at, purchased_at,
   will_renew, linked_purchase_token, auto_resume_time, state_as_of, grace_period_expires_at, updated_at)
  SELECT * FROM pg_temp.source_subs;
INSERT INTO onesub_mt.onesub_purchases
  (transaction_id, user_id, product_id, platform, type, quantity, purchased_at, created_at)
  SELECT * FROM pg_temp.source_purchases;
COMMIT;
