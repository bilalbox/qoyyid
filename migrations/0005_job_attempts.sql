-- Bounds the cron sweep's recovery of stuck jobs, so neither a submission nor a
-- merge that keeps dying can be retried forever.
ALTER TABLE jobs ADD COLUMN submit_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN merge_attempts INTEGER NOT NULL DEFAULT 0;
