-- Performance Indexes for AWTMods
CREATE INDEX IF NOT EXISTS idx_applications_status_platform_updated
  ON applications (status, platform, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_applications_package_name
  ON applications (package_name);

CREATE INDEX IF NOT EXISTS idx_application_versions_app_latest_status
  ON application_versions (application_id, is_latest, status);

CREATE INDEX IF NOT EXISTS idx_downloads_app_downloaded_at
  ON downloads (application_id, downloaded_at DESC);

CREATE INDEX IF NOT EXISTS idx_screenshots_app_sort
  ON screenshots (application_id, sort_order ASC);

-- Infrastructure Audit & Outbox Tables
CREATE TABLE IF NOT EXISTS infra_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  provider_id TEXT,
  status TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  details JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_infra_audit_logs_created
  ON infra_audit_logs (created_at DESC);
