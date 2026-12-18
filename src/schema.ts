export const SCHEMA = `
CREATE TABLE IF NOT EXISTS facts (
  id SERIAL PRIMARY KEY,
  category TEXT NOT NULL,
  fact TEXT NOT NULL,
  source TEXT NOT NULL,
  source_ref TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  superseded_by INT REFERENCES facts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS answers (
  id SERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  question_type TEXT,
  role_type TEXT,
  company TEXT,
  approved BOOLEAN NOT NULL DEFAULT FALSE,
  reusable BOOLEAN NOT NULL DEFAULT TRUE,
  times_used INT NOT NULL DEFAULT 0,
  application_id INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS applications (
  id SERIAL PRIMARY KEY,
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  job_id TEXT,
  url TEXT,
  location TEXT,
  ats TEXT,
  resume_used TEXT,
  tier TEXT NOT NULL DEFAULT 'mass',
  status TEXT NOT NULL DEFAULT 'saved',
  notes TEXT,
  submitted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS applications_company_idx ON applications (lower(company));
CREATE TABLE IF NOT EXISTS submitted_answers (
  id SERIAL PRIMARY KEY,
  application_id INT NOT NULL REFERENCES applications(id),
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  answer_id INT REFERENCES answers(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS contacts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT,
  company TEXT NOT NULL,
  domain TEXT,
  linkedin_url TEXT,
  email TEXT,
  email_source TEXT,
  email_confidence TEXT,
  patterns_tried INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  application_id INT REFERENCES applications(id),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contacts_company_idx ON contacts (lower(company));
CREATE TABLE IF NOT EXISTS email_patterns (
  domain TEXT PRIMARY KEY,
  pattern TEXT,
  status TEXT NOT NULL DEFAULT 'guessed',
  evidence TEXT,
  catch_all BOOLEAN,
  accepts_mail BOOLEAN,
  bounces INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sends (
  id SERIAL PRIMARY KEY,
  contact_id INT NOT NULL REFERENCES contacts(id),
  to_email TEXT NOT NULL,
  subject TEXT,
  gmail_message_id TEXT,
  gmail_thread_id TEXT,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  bounced BOOLEAN NOT NULL DEFAULT FALSE,
  bounced_at TIMESTAMPTZ,
  checked_1h BOOLEAN NOT NULL DEFAULT FALSE,
  checked_24h BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS apollo_usage (
  id SERIAL PRIMARY KEY,
  contact_id INT REFERENCES contacts(id),
  reason TEXT NOT NULL,
  credits NUMERIC NOT NULL DEFAULT 1,
  result TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lessons (
  id SERIAL PRIMARY KEY,
  topic TEXT NOT NULL,
  lesson TEXT NOT NULL,
  source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS handoffs (
  id SERIAL PRIMARY KEY,
  platform TEXT NOT NULL,
  summary TEXT NOT NULL,
  next_steps TEXT,
  open_items JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL
);
INSERT INTO settings (key, value) VALUES
  ('mass_apps_daily_cap', '45'),
  ('company_bounce_cap', '3'),
  ('daily_send_limit', '250'),
  ('max_patterns_per_person', '2'),
  ('max_years_experience', '3'),
  ('guessing_paused', 'false'),
  ('scout_max_age_hours', '24'),
  ('scout_exclude_agencies', 'true')
ON CONFLICT (key) DO NOTHING;
DELETE FROM settings WHERE key IN ('weekly_bounce_cap', 'weekly_bounce_rate_pct', 'min_sends_for_rate');

-- Project Lab: finish, deploy, improve and suggest for Vishwa's projects
CREATE TABLE IF NOT EXISTS projects (
  id SERIAL PRIMARY KEY,
  repo TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  one_liner TEXT,
  problem TEXT,
  status TEXT NOT NULL DEFAULT 'not_started',
  in_scope BOOLEAN NOT NULL DEFAULT TRUE,
  live_url TEXT,
  deploy_method TEXT,
  architecture TEXT,
  stack TEXT,
  decisions TEXT,
  failures TEXT,
  metrics TEXT,
  skills_proven TEXT[] NOT NULL DEFAULT '{}',
  talking_points TEXT,
  v2_list TEXT[] NOT NULL DEFAULT '{}',
  done_checklist JSONB NOT NULL DEFAULT '{}'::jsonb,
  tasks_locked BOOLEAN NOT NULL DEFAULT FALSE,
  last_synced_commit TEXT,
  last_synced_at TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  shipped_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pl_tasks (
  id SERIAL PRIMARY KEY,
  project_id INT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  detail TEXT,
  minutes INT NOT NULL DEFAULT 30,
  order_no INT NOT NULL DEFAULT 0,
  milestone TEXT,
  status TEXT NOT NULL DEFAULT 'todo',
  pr_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pl_tasks_project_idx ON pl_tasks (project_id, order_no);
CREATE TABLE IF NOT EXISTS pl_changes (
  id SERIAL PRIMARY KEY,
  project_id INT NOT NULL REFERENCES projects(id),
  task_id INT REFERENCES pl_tasks(id),
  idea_id INT,
  branch TEXT NOT NULL,
  pr_url TEXT,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  check_back_q TEXT,
  check_back_result TEXT,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS pl_ideas (
  id SERIAL PRIMARY KEY,
  project_id INT NOT NULL REFERENCES projects(id),
  idea TEXT NOT NULL,
  why TEXT,
  skills TEXT[] NOT NULL DEFAULT '{}',
  job_count INT,
  effort TEXT,
  demo_value TEXT,
  score NUMERIC,
  kind TEXT NOT NULL DEFAULT 'improvement',
  status TEXT NOT NULL DEFAULT 'pitched',
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Scout: finds, filters and ranks job postings
CREATE TABLE IF NOT EXISTS scout_runs (
  id SERIAL PRIMARY KEY,
  sources TEXT[] NOT NULL DEFAULT '{}',
  query TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  notes TEXT,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS scout_watchlist (
  id SERIAL PRIMARY KEY,
  company TEXT NOT NULL,
  ats TEXT NOT NULL,
  token TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL DEFAULT 'manual',
  last_checked_at TIMESTAMPTZ,
  last_jobs INT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ats, token)
);
CREATE TABLE IF NOT EXISTS scout_watchlist_misses (
  company TEXT PRIMARY KEY,
  tried_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS jobs (
  id SERIAL PRIMARY KEY,
  run_id INT REFERENCES scout_runs(id),
  source TEXT NOT NULL,
  external_id TEXT,
  url TEXT NOT NULL,
  company TEXT NOT NULL,
  real_employer TEXT,
  role TEXT NOT NULL,
  location TEXT,
  work_mode TEXT,
  posted_at TIMESTAMPTZ,
  is_repost BOOLEAN,
  repost_proof TEXT,
  min_years NUMERIC,
  years_quote TEXT,
  requires_cs_degree BOOLEAN NOT NULL DEFAULT FALSE,
  swe_focused BOOLEAN NOT NULL DEFAULT FALSE,
  is_agency BOOLEAN NOT NULL DEFAULT FALSE,
  hiring_manager TEXT,
  salary_min INT,
  salary_max INT,
  skills TEXT[] NOT NULL DEFAULT '{}',
  signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  fit_score NUMERIC,
  fit_reason TEXT,
  resume TEXT,
  flags TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'shortlisted',
  reject_reasons TEXT[] NOT NULL DEFAULT '{}',
  application_id INT REFERENCES applications(id),
  qa_checked BOOLEAN NOT NULL DEFAULT FALSE,
  qa_result TEXT,
  extracted JSONB NOT NULL DEFAULT '{}'::jsonb,
  found_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_source_ext_idx ON jobs (source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs (status, fit_score DESC);
CREATE INDEX IF NOT EXISTS jobs_company_idx ON jobs (lower(company));
CREATE TABLE IF NOT EXISTS job_skills (
  job_id INT NOT NULL REFERENCES jobs(id),
  skill TEXT NOT NULL,
  PRIMARY KEY (job_id, skill)
);

-- Stylist: resume and portfolio content, published on Vishwa's approval
CREATE TABLE IF NOT EXISTS stylist_items (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  parent_key TEXT,
  surfaces TEXT[] NOT NULL DEFAULT '{}',
  content JSONB NOT NULL,
  fact_ids INT[] NOT NULL DEFAULT '{}',
  order_no INT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS stylist_changes (
  id SERIAL PRIMARY KEY,
  trigger TEXT NOT NULL,
  summary TEXT NOT NULL,
  ops JSONB NOT NULL,
  checks JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  reverts INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ
);

-- Administrator: applies end to end; autopilot set by Vishwa on Nov 20, 2026
ALTER TABLE applications ADD COLUMN IF NOT EXISTS jd_text TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS autopilot BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS handoff_reason TEXT;
CREATE INDEX IF NOT EXISTS applications_company_idx ON applications (lower(company));
INSERT INTO settings (key, value) VALUES ('admin_autopilot', 'true') ON CONFLICT (key) DO NOTHING;

-- Administrator fail-safes (Nov 20, 2026): runs, per-run cap, failure circuit breaker
CREATE TABLE IF NOT EXISTS admin_runs (
  id SERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  cap INT NOT NULL,
  trigger TEXT,
  summary JSONB
);
ALTER TABLE applications ADD COLUMN IF NOT EXISTS run_id INT;
ALTER TABLE admin_runs ADD COLUMN IF NOT EXISTS worker_platform TEXT;
ALTER TABLE admin_runs ADD COLUMN IF NOT EXISTS worker_token UUID;
ALTER TABLE admin_runs ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ;
ALTER TABLE admin_runs ADD COLUMN IF NOT EXISTS checkpoint JSONB;
INSERT INTO settings (key, value) VALUES ('admin_run_cap', '15') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_max_failure_streak', '3') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_failure_streak', '0') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_paused_reason', 'null') ON CONFLICT (key) DO NOTHING;

-- Postman: outreach for the jobs Vishwa selects, 25 relevant people per company (Nov 22, 2026)
CREATE TABLE IF NOT EXISTS postman_campaigns (
  id SERIAL PRIMARY KEY,
  application_id INT REFERENCES applications(id),
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  domain TEXT,
  job_url TEXT,
  job_location TEXT,
  resume_variant TEXT NOT NULL,
  target INT NOT NULL DEFAULT 25,
  status TEXT NOT NULL DEFAULT 'finding',
  stop_reason TEXT,
  approved_quote TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS postman_campaign_open_idx ON postman_campaigns (lower(company), lower(role)) WHERE status NOT IN ('stopped', 'done');
CREATE TABLE IF NOT EXISTS postman_people (
  id SERIAL PRIMARY KEY,
  campaign_id INT NOT NULL REFERENCES postman_campaigns(id),
  name TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT,
  linkedin_url TEXT,
  source TEXT,
  evidence TEXT,
  public_email TEXT,
  bucket TEXT NOT NULL,
  score NUMERIC NOT NULL,
  cta TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate',
  reason TEXT,
  contact_id INT REFERENCES contacts(id),
  email TEXT,
  email_source TEXT,
  email_confidence TEXT,
  pattern TEXT,
  wave INT,
  subject TEXT,
  html TEXT,
  body TEXT,
  sha256 TEXT,
  send_id INT REFERENCES sends(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS postman_single_dispatch_idx ON postman_people (status) WHERE status = 'dispatching';
CREATE UNIQUE INDEX IF NOT EXISTS postman_people_name_idx ON postman_people (campaign_id, lower(name));
INSERT INTO settings (key, value) VALUES ('postman_target', '25') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_recruiter_share', '0.4') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_canary_size', '3') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_min_gap_seconds', '20') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_gmail_daily_ceiling', '450') ON CONFLICT (key) DO NOTHING;
-- Entrepreneur: daily cron emails founders of US YC agent startups (Nov 23, 2026). Code end to end; the only LLM call writes the why line.
-- An older, unmerged Entrepreneur design (PR #14) used the same table names with a different shape. If those tables exist,
-- keep them under *_pr14 names (nothing is dropped) so the tables below are created fresh.
DO $ent$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'ent_companies' AND column_name = 'track_status')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'ent_companies' AND column_name = 'yc_slug') THEN
    ALTER INDEX IF EXISTS ent_founders_name_idx RENAME TO ent_founders_pr14_name_idx;
    ALTER INDEX IF EXISTS ent_founders_status_idx RENAME TO ent_founders_pr14_status_idx;
    ALTER TABLE IF EXISTS ent_founders RENAME TO ent_founders_pr14;
    ALTER TABLE ent_companies RENAME TO ent_companies_pr14;
  END IF;
END $ent$;
CREATE TABLE IF NOT EXISTS ent_companies (
  id SERIAL PRIMARY KEY,
  yc_slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  batch TEXT,
  batch_key INT,
  one_liner TEXT,
  description TEXT,
  website TEXT,
  domain TEXT,
  location TEXT,
  team_size INT,
  status TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  yc_url TEXT NOT NULL,
  agent_terms TEXT[] NOT NULL DEFAULT '{}',
  search_term TEXT,
  founders_fetched_at TIMESTAMPTZ,
  founders_error TEXT,
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ent_companies_batch_idx ON ent_companies (batch_key DESC NULLS LAST, id);
CREATE TABLE IF NOT EXISTS ent_founders (
  id SERIAL PRIMARY KEY,
  company_id INT NOT NULL REFERENCES ent_companies(id),
  name TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT,
  title TEXT,
  linkedin_url TEXT,
  twitter_url TEXT,
  email TEXT,
  email_source TEXT CHECK (email_source IN ('public', 'apollo')),
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  email_lookup_at TIMESTAMPTZ,
  why_line TEXT,
  why_source TEXT,
  email_status TEXT NOT NULL DEFAULT 'new' CHECK (email_status IN ('new', 'sending', 'no_verified_email', 'blocked', 'sent', 'bounced', 'replied')),
  status_reason TEXT,
  contact_id INT REFERENCES contacts(id),
  send_id INT REFERENCES sends(id),
  contacted_at TIMESTAMPTZ,
  gmail_message_id TEXT,
  gmail_thread_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ent_founders_name_idx ON ent_founders (company_id, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS ent_founders_email_idx ON ent_founders (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ent_founders_linkedin_idx ON ent_founders (lower(linkedin_url)) WHERE linkedin_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS ent_founders_status_idx ON ent_founders (email_status, updated_at);
CREATE TABLE IF NOT EXISTS ent_runs (
  id SERIAL PRIMARY KEY,
  trigger TEXT NOT NULL,
  dry_run BOOLEAN NOT NULL DEFAULT FALSE,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
INSERT INTO settings (key, value) VALUES ('entrepreneur_enabled', 'false') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('entrepreneur_dry_run', 'false') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('entrepreneur_lock', '{"until": "1970-01-01T00:00:00Z"}') ON CONFLICT (key) DO NOTHING;

-- Postman cron (Dec 2026): unattended daily outreach for LinkedIn saved jobs. Everything ships OFF.
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS job_id INT REFERENCES jobs(id);
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS cron_eligible BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS standing_auth_id INT;
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS apollo_org_id TEXT;
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS personal_line TEXT;
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS personal_line_source TEXT;
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS deferred_ticks INT NOT NULL DEFAULT 0;
ALTER TABLE postman_campaigns ADD COLUMN IF NOT EXISTS last_deferred_reason TEXT;
ALTER TABLE postman_people ADD COLUMN IF NOT EXISTS apollo_person_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS postman_state TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS postman_note TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS saved_seen_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS jobs_postman_state_idx ON jobs (postman_state, found_at) WHERE postman_state IS NOT NULL;
CREATE TABLE IF NOT EXISTS postman_standing_auth (
  id SERIAL PRIMARY KEY,
  template_hash TEXT NOT NULL,
  allowed_resume_variants TEXT[] NOT NULL,
  daily_cap INT NOT NULL,
  per_company_cap INT NOT NULL DEFAULT 20,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  bound_sender TEXT NOT NULL,
  suspended_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > starts_at AND expires_at <= starts_at + interval '30 days'),
  CHECK (daily_cap > 0 AND per_company_cap > 0)
);
CREATE TABLE IF NOT EXISTS postman_apollo_candidates (
  id SERIAL PRIMARY KEY,
  campaign_id INT NOT NULL REFERENCES postman_campaigns(id),
  apollo_person_id TEXT NOT NULL,
  title TEXT,
  location TEXT,
  bucket TEXT NOT NULL,
  score NUMERIC NOT NULL,
  cta TEXT NOT NULL,
  why TEXT,
  rank INT NOT NULL,
  result TEXT,
  enriched_at TIMESTAMPTZ,
  UNIQUE (campaign_id, apollo_person_id)
);
CREATE TABLE IF NOT EXISTS postman_orgs (
  company_key TEXT PRIMARY KEY,
  apollo_org_id TEXT,
  name TEXT,
  domain TEXT,
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS postman_notifications (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  gmail_message_id TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS postman_model_usage (
  id SERIAL PRIMARY KEY,
  campaign_id INT,
  job_id INT,
  model TEXT NOT NULL,
  input_tokens INT,
  output_tokens INT,
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS postman_cron_runs (
  id SERIAL PRIMARY KEY,
  mode TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  report JSONB,
  error TEXT
);
INSERT INTO settings (key, value) VALUES ('postman_cron_enabled', 'false') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_daily_cap', '400') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_allow_public', 'false') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_require_claimed_send', 'false') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_apollo_daily_credits', '150') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_companies_per_day', '20') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_people_per_campaign', '20') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_window_start_hour', '10') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_window_end_hour', '20') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_defer_flag_ticks', '6') ON CONFLICT (key) DO NOTHING;
ALTER TABLE postman_orgs ADD COLUMN IF NOT EXISTS employees INT;
INSERT INTO settings (key, value) VALUES ('postman_small_company_employees', '200') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_small_company_people', '10') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('postman_cron_lock', '{"until": "1970-01-01T00:00:00Z"}') ON CONFLICT (key) DO NOTHING;

-- One time (Dec 17 2026): pickOrg used to take Apollo's first same-name org, so some campaigns (Handshake, Intelligems,
-- SnapMagic and older ones) found nobody. Forget those cached org picks and queue the jobs again for the cron.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'migr_20261217_requeue_empty_orgs') THEN
    DELETE FROM postman_orgs o USING postman_campaigns c
      WHERE c.created_by = 'cron' AND c.status = 'stopped' AND c.stop_reason = 'no verified US contacts found'
        AND NOT EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id)
        AND c.apollo_org_id IS NOT NULL AND o.apollo_org_id = c.apollo_org_id;
    UPDATE jobs j SET postman_state = 'queued', postman_note = 'requeued Dec 17 2026 after the company-match fix', updated_at = now()
      FROM postman_campaigns c
      WHERE c.job_id = j.id AND c.created_by = 'cron' AND c.status = 'stopped' AND c.stop_reason = 'no verified US contacts found'
        AND NOT EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id)
        AND j.postman_state IN ('no_verified', 'no_org');
    UPDATE postman_campaigns c SET stop_reason = 'no verified US contacts found (requeued Dec 17 2026)'
      WHERE c.created_by = 'cron' AND c.status = 'stopped' AND c.stop_reason = 'no verified US contacts found'
        AND NOT EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id);
    INSERT INTO settings (key, value) VALUES ('migr_20261217_requeue_empty_orgs', 'true') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- One time (Dec 17 2026, evening): pickOrg took the ACCOUNT id of companies already saved in Apollo instead of their
-- organization id, so people search found nobody (Hex, Handshake, n8n...). Forget those cached picks and queue the jobs again.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'migr_20261217b_requeue_account_ids') THEN
    DELETE FROM postman_orgs o USING postman_campaigns c
      WHERE c.created_by = 'cron' AND c.status = 'stopped'
        AND (c.stop_reason LIKE 'Apollo search found no US people%' OR c.stop_reason LIKE 'no verified US contacts found (% of %')
        AND NOT EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id)
        AND c.apollo_org_id IS NOT NULL AND o.apollo_org_id = c.apollo_org_id;
    UPDATE jobs j SET postman_state = 'queued', postman_note = 'requeued Dec 17 2026 after the Apollo account id fix', updated_at = now()
      FROM postman_campaigns c
      WHERE c.job_id = j.id AND c.created_by = 'cron' AND c.status = 'stopped'
        AND (c.stop_reason LIKE 'Apollo search found no US people%' OR c.stop_reason LIKE 'no verified US contacts found (% of %')
        AND NOT EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id)
        AND j.postman_state IN ('no_verified', 'no_org');
    UPDATE postman_campaigns c SET stop_reason = left(c.stop_reason || ' (requeued after account id fix)', 300)
      WHERE c.created_by = 'cron' AND c.status = 'stopped'
        AND (c.stop_reason LIKE 'Apollo search found no US people%' OR c.stop_reason LIKE 'no verified US contacts found (% of %')
        AND NOT EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id);
    INSERT INTO settings (key, value) VALUES ('migr_20261217b_requeue_account_ids', 'true') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Auto-apply, code first (Dec 2026): which option finished each application, reason codes, form plan cache,
-- encrypted portal credentials, confirmation emails, model usage.
ALTER TABLE applications ADD COLUMN IF NOT EXISTS ats_tier INT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS finish_option TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS reason_code TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS confirmation_source TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS form_plan_key TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS park_url TEXT;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS apply_url TEXT;
ALTER TABLE admin_runs ADD COLUMN IF NOT EXISTS dry_run BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS applications_unconfirmed_idx ON applications (submitted_at) WHERE status = 'submitted' AND confirmed_at IS NULL;
CREATE TABLE IF NOT EXISTS form_plans (
  key TEXT PRIMARY KEY,
  ats TEXT NOT NULL,
  labels TEXT[] NOT NULL,
  plan JSONB NOT NULL,
  hits INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS portal_credentials (
  id SERIAL PRIMARY KEY,
  employer TEXT NOT NULL,
  ats TEXT NOT NULL,
  portal_url TEXT NOT NULL,
  host TEXT NOT NULL,
  username TEXT NOT NULL,
  password_box TEXT NOT NULL,
  password_variant INT NOT NULL DEFAULT 0,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  UNIQUE (host, username)
);
CREATE TABLE IF NOT EXISTS admin_model_usage (
  id SERIAL PRIMARY KEY,
  application_id INT,
  question TEXT,
  model TEXT,
  input_tokens INT,
  output_tokens INT,
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO settings (key, value) VALUES ('admin_model_answers', 'true') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_reuse_unapproved_answers', 'true') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_confirm_min_sample', '10') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_confirm_min_rate', '0.3') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('linkedin_saved_count', 'null') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_saved_only', 'true') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_code_only', 'true') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('admin_saved_since', '"2026-12-16T00:10:00Z"') ON CONFLICT (key) DO NOTHING;
`;
