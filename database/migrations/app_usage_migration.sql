-- app_usage_migration.sql
--
-- Who uses the iPhone and Android app (Observe → App users).
--
--   app_usage   one row per person and platform: the app version they were
--               last on, and when the app was first and last used.
--
-- request_events can answer this for only as long as it is kept (30 days),
-- so the page has this small table of its own, written by
-- services/observe/appUsage.js at most every 5 minutes a person.
--
-- The backfill reads what request_events and push_devices still hold. It is
-- safe to run again: it only ever widens first_seen_at and last_seen_at.
-- Entirely additive. Apply BEFORE the backend that writes it.

BEGIN;

CREATE TABLE IF NOT EXISTS app_usage (
  user_id       UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  platform      TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  -- What the app says it is (X-App-Client). Null for an app older than that header.
  app_version   TEXT,
  -- The iPhone build number from the User-Agent. Android doesn't send one.
  build         TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, platform)
);
ALTER TABLE app_usage ENABLE ROW LEVEL SECURITY;

WITH seen AS (
  SELECT r.user_id, 'ios' AS platform, NULL::text AS app_version,
         substring(r.user_agent FROM '^SchoolMule/([0-9]+)') AS build,
         r.ts AS first_ts, r.ts AS last_ts
  FROM request_events r
  WHERE r.user_id IS NOT NULL AND r.impersonator_id IS NULL
    AND r.user_agent ~ '^SchoolMule/[0-9]+ CFNetwork/'
  UNION ALL
  SELECT r.user_id, 'android', NULL, NULL, r.ts, r.ts
  FROM request_events r
  WHERE r.user_id IS NOT NULL AND r.impersonator_id IS NULL
    AND r.user_agent LIKE 'okhttp/%'
  UNION ALL
  SELECT d.user_id, d.platform, d.app_version, NULL, d.created_at, d.last_seen_at
  FROM push_devices d
), agg AS (
  SELECT user_id, platform,
         (array_agg(app_version ORDER BY last_ts DESC) FILTER (WHERE app_version IS NOT NULL))[1] AS app_version,
         (array_agg(build ORDER BY last_ts DESC) FILTER (WHERE build IS NOT NULL))[1] AS build,
         MIN(first_ts) AS first_seen_at, MAX(last_ts) AS last_seen_at
  FROM seen GROUP BY user_id, platform
)
INSERT INTO app_usage (user_id, platform, app_version, build, first_seen_at, last_seen_at)
SELECT a.user_id, a.platform,
       -- An iPhone's build number is newer than the version its push token was saved with.
       CASE WHEN a.build IS NULL THEN a.app_version END,
       a.build, a.first_seen_at, a.last_seen_at
FROM agg a JOIN users u ON u.user_id = a.user_id
ON CONFLICT (user_id, platform) DO UPDATE
  SET first_seen_at = LEAST(app_usage.first_seen_at, EXCLUDED.first_seen_at),
      last_seen_at  = GREATEST(app_usage.last_seen_at, EXCLUDED.last_seen_at);

COMMIT;
