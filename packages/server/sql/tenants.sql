-- Apply as the migration owner after schema.sql. Runtime logins must have
-- no DDL, role management, BYPASSRLS or membership in another tenant role.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('onesub_google_jobs'));
CREATE SCHEMA IF NOT EXISTS onesub_mt;
REVOKE ALL ON SCHEMA onesub_mt FROM PUBLIC;

CREATE TABLE IF NOT EXISTS onesub_mt.onesub_subscriptions (
  app_id TEXT NOT NULL DEFAULT substr(current_user::text, 12),
  LIKE public.onesub_subscriptions INCLUDING DEFAULTS,
  PRIMARY KEY (app_id, original_transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_onesub_subscriptions_user_id
  ON onesub_mt.onesub_subscriptions (app_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_onesub_subscriptions_status_updated
  ON onesub_mt.onesub_subscriptions (app_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_onesub_subscriptions_platform_updated
  ON onesub_mt.onesub_subscriptions (app_id, platform, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_onesub_subscriptions_product
  ON onesub_mt.onesub_subscriptions (app_id, product_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS onesub_mt.onesub_purchases (
  app_id TEXT NOT NULL DEFAULT substr(current_user::text, 12),
  LIKE public.onesub_purchases INCLUDING DEFAULTS,
  PRIMARY KEY (app_id, transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_onesub_purchases_user_id
  ON onesub_mt.onesub_purchases (app_id, user_id, purchased_at DESC);
CREATE INDEX IF NOT EXISTS idx_onesub_purchases_user_product
  ON onesub_mt.onesub_purchases (app_id, user_id, product_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_onesub_purchases_non_consumable
  ON onesub_mt.onesub_purchases (app_id, user_id, product_id)
  WHERE type = 'non_consumable';

CREATE TABLE IF NOT EXISTS onesub_mt.onesub_google_jobs (
  app_id TEXT NOT NULL DEFAULT substr(current_user::text, 12),
  id BIGSERIAL,
  payload JSONB NOT NULL,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, id)
);
CREATE INDEX IF NOT EXISTS idx_onesub_google_due
  ON onesub_mt.onesub_google_jobs (app_id, available_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['onesub_subscriptions','onesub_purchases','onesub_google_jobs'] LOOP
    EXECUTE format('ALTER TABLE onesub_mt.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE onesub_mt.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant ON onesub_mt.%I', t);
    EXECUTE format($policy$
      CREATE POLICY tenant ON onesub_mt.%I
        -- An uncorrelated scalar subquery resolves the role once per statement.
        -- PostgreSQL applies USING as WITH CHECK for this ALL policy too.
        USING (app_id = (SELECT CASE
          WHEN current_user::text ~ '^onesub_app_[a-z][a-z0-9_]{0,47}$'
          THEN substr(current_user::text, 12) END))
    $policy$, t);
  END LOOP;
END $$;
COMMIT;
