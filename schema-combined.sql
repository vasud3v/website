-- ============================================================================
-- CHUGLII COMPLETE CONSOLIDATED DATABASE SCHEMA (FRONTEND + BACKEND)
-- ============================================================================
-- Target: Fresh OR existing Supabase / PostgreSQL database.
-- Fully idempotent: safe to execute multiple times without data loss.
-- Contains:
--   * Extensions (pgcrypto, pg_trgm)
--   * All 10 public sequences
--   * All 37 public tables (Backend DVR fleet + Frontend Web app + Telemetry)
--   * All 50+ performance & text search indexes
--   * All 3 optimized lateral views
--   * All 37 RPC functions & coordination triggers
--   * Complete Row-Level Security (RLS) policies
--   * API role permissions (service_role, anon, authenticated)
--   * Storage fillfactors & autovacuum tuning
-- ============================================================================

-- ── 1. Extensions ────────────────────────────────────────────────────────────
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA extensions GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- ── 2. Sequences ─────────────────────────────────────────────────────────────
CREATE SEQUENCE IF NOT EXISTS public.comment_likes_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.comments_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.performer_follows_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.reactions_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.requests_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.saved_videos_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.user_collection_items_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.user_notifications_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.watch_history_id_seq;
CREATE SEQUENCE IF NOT EXISTS public.watch_later_items_id_seq;

-- ── 3. Tables ────────────────────────────────────────────────────────────────

-- 3.1 Migration Tracker
CREATE TABLE IF NOT EXISTS public._schema_migrations (
  name text PRIMARY KEY,
  applied_at timestamptz DEFAULT now()
);

-- 3.2 App Settings & DVR Config
CREATE TABLE IF NOT EXISTS public.app_settings (
  key varchar(255) PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz DEFAULT now()
);

-- 3.3 Node Fleet Registry
CREATE TABLE IF NOT EXISTS public.nodes (
  node_id text PRIMARY KEY,
  hostname text NOT NULL DEFAULT '',
  instance_label text NOT NULL DEFAULT '',
  software_version text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline','draining')),
  current_load integer NOT NULL DEFAULT 0,
  last_heartbeat timestamptz NOT NULL DEFAULT now(),
  web_url text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  session_deadline timestamptz
);

-- 3.4 Controller Leader Lease
CREATE TABLE IF NOT EXISTS public.controller_lease (
  id integer PRIMARY KEY,
  node_id text,
  acquired_at timestamptz DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.controller_lease (id, node_id, acquired_at, expires_at)
VALUES (1, NULL, now(), now() - interval '1 second')
ON CONFLICT (id) DO NOTHING;

-- 3.5 Channel Catalogue
CREATE TABLE IF NOT EXISTS public.channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username varchar(255) UNIQUE NOT NULL,
  is_paused boolean DEFAULT false,
  framerate integer DEFAULT 30,
  resolution integer DEFAULT 1080,
  pattern text DEFAULT 'videos/{{.Username}}_{{.Year}}-{{.Month}}-{{.Day}}_{{.Hour}}-{{.Minute}}-{{.Second}}{{if .Sequence}}_{{.Sequence}}{{end}}',
  max_duration integer DEFAULT 0,
  max_filesize integer DEFAULT 0,
  compress boolean DEFAULT false,
  created_at bigint NOT NULL DEFAULT (extract(epoch from now())*1000)::bigint,
  updated_at timestamptz DEFAULT now()
);

-- 3.6 Channel Assignments (Shared Coordination Pool)
CREATE TABLE IF NOT EXISTS public.channel_assignments (
  username text NOT NULL,
  site text NOT NULL DEFAULT 'chaturbate' CHECK (site IN ('chaturbate','stripchat')),
  assigned_node text REFERENCES public.nodes(node_id),
  status text NOT NULL DEFAULT 'unassigned' CHECK (status IN ('unassigned','claimed','recording','paused','error')),
  is_live boolean NOT NULL DEFAULT false,
  live_checked_at timestamptz,
  assigned_at timestamptz,
  last_heartbeat timestamptz,
  framerate integer NOT NULL DEFAULT 60,
  resolution integer NOT NULL DEFAULT 2160,
  pattern text NOT NULL DEFAULT '',
  max_duration integer NOT NULL DEFAULT 60,
  max_filesize integer NOT NULL DEFAULT 0,
  compress boolean NOT NULL DEFAULT false,
  min_duration_before_upload integer NOT NULL DEFAULT 1200,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_recorded_at timestamptz,
  PRIMARY KEY (username, site)
);

-- 3.7 Channel Logs
CREATE TABLE IF NOT EXISTS public.channel_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid,
  username varchar(255) NOT NULL,
  log_level text NOT NULL DEFAULT 'info',
  message text NOT NULL,
  instance_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3.8 Recordings Metadata
CREATE TABLE IF NOT EXISTS public.recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid REFERENCES public.channels(id) ON DELETE CASCADE,
  username varchar(255) NOT NULL,
  filename varchar(500) UNIQUE NOT NULL,
  timestamp timestamptz NOT NULL,
  room_title text,
  tags text[],
  viewers integer DEFAULT 0,
  resolution varchar(50),
  framerate integer,
  filesize bigint DEFAULT 0,
  duration double precision DEFAULT 0,
  gender varchar(50),
  end_reason text,
  thumbnail_url text,
  sprite_url text,
  embed_url text,
  preview_url text,
  seekstreaming_poster_url text,
  seekstreaming_preview_url text,
  thumbnail_mirrors jsonb,
  sprite_mirrors jsonb,
  preview_mirrors jsonb,
  instance_id text DEFAULT 'default',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  sprite_vtt_url text,
  thumb_attempt_at timestamptz
);

-- Canary Probe Sentinel Recording (used by write path health probes to satisfy FK constraints)
INSERT INTO public.recordings (id, username, filename, timestamp, instance_id, room_title)
VALUES ('00000000-0000-0000-0000-000000000000', '__write_path_probe__', '__write_path_probe__.mp4', now(), 'sentinel', 'Canary Probe Recording')
ON CONFLICT (id) DO NOTHING;

-- 3.9 Upload Links (Multi-Host Mirrors)
CREATE TABLE IF NOT EXISTS public.upload_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recording_id uuid REFERENCES public.recordings(id) ON DELETE CASCADE,
  host varchar(100) NOT NULL,
  url text NOT NULL,
  instance_id text DEFAULT 'default',
  uploaded_at timestamptz DEFAULT now(),
  UNIQUE (recording_id, host)
);

-- 3.10 Upload Journal
CREATE TABLE IF NOT EXISTS public.upload_journal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_hash text NOT NULL,
  filename text NOT NULL,
  host text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  link text,
  error_msg text,
  file_size bigint,
  instance_id text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  UNIQUE (file_hash, host)
);

-- 3.11 Pipeline States (Crash Recovery)
CREATE TABLE IF NOT EXISTS public.pipeline_states (
  file_hash text PRIMARY KEY,
  file_path text NOT NULL,
  filename text NOT NULL,
  username text NOT NULL DEFAULT '',
  file_size bigint DEFAULT 0,
  current_stage text NOT NULL DEFAULT 'thumbnail',
  failed boolean DEFAULT false,
  last_error text DEFAULT '',
  thumb_url text DEFAULT '',
  sprite_url text DEFAULT '',
  preview_url text DEFAULT '',
  thumb_mirrors jsonb,
  sprite_mirrors jsonb,
  preview_mirrors jsonb,
  embed_url text DEFAULT '',
  links text DEFAULT '{}',
  retries integer NOT NULL DEFAULT 0,
  node_id text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

-- 3.12 Preview Images
CREATE TABLE IF NOT EXISTS public.preview_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recording_id uuid REFERENCES public.recordings(id) ON DELETE CASCADE,
  filename varchar(500) UNIQUE NOT NULL,
  thumbnail_url text,
  sprite_url text,
  preview_url text,
  thumbnail_mirrors jsonb,
  sprite_mirrors jsonb,
  preview_mirrors jsonb,
  instance_id text DEFAULT 'default',
  uploaded_at timestamptz DEFAULT now(),
  sprite_vtt_url text
);

-- 3.13 Host Backoffs
CREATE TABLE IF NOT EXISTS public.upload_host_backoffs (
  host text PRIMARY KEY,
  backoff_until timestamptz NOT NULL,
  reason text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3.14 Tunnels Registry
CREATE TABLE IF NOT EXISTS public.tunnels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url text NOT NULL,
  run_id integer,
  is_active boolean DEFAULT true,
  instance_id text DEFAULT 'default',
  created_at timestamptz DEFAULT now(),
  expires_at timestamptz
);

-- 3.15 Disk Usage Telemetry
CREATE TABLE IF NOT EXISTS public.disk_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id text,
  total_bytes bigint NOT NULL,
  used_bytes bigint NOT NULL,
  free_bytes bigint NOT NULL,
  percent_used integer NOT NULL,
  recorded_at timestamptz DEFAULT now()
);

-- 3.16 Autopilot Pool Cache
CREATE TABLE IF NOT EXISTS public.pool_autopilot (
  username text PRIMARY KEY,
  gender text NOT NULL,
  viewers integer NOT NULL DEFAULT 0,
  added_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3.17 Social & Community: Comments & Likes
CREATE TABLE IF NOT EXISTS public.comments (
  id integer PRIMARY KEY DEFAULT nextval('public.comments_id_seq'),
  recording_id text NOT NULL,
  parent_id integer,
  author text NOT NULL,
  content text NOT NULL,
  session_id text,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.comment_likes (
  id integer PRIMARY KEY DEFAULT nextval('public.comment_likes_id_seq'),
  comment_id integer NOT NULL,
  session_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.reactions (
  id integer PRIMARY KEY DEFAULT nextval('public.reactions_id_seq'),
  recording_id text NOT NULL,
  session_id text NOT NULL,
  type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.requests (
  id integer PRIMARY KEY DEFAULT nextval('public.requests_id_seq'),
  user_id text NOT NULL,
  platform text NOT NULL DEFAULT 'chaturbate',
  performer_username text,
  stream_link text,
  notes text,
  priority text NOT NULL DEFAULT 'normal',
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3.18 User Profiles & Roles
CREATE TABLE IF NOT EXISTS public.user_profiles (
  user_id text PRIMARY KEY,
  display_name text,
  avatar_url text,
  bio text,
  username text,
  email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.user_roles (
  user_id text PRIMARY KEY,
  role text NOT NULL DEFAULT 'user',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.performer_follows (
  id integer PRIMARY KEY DEFAULT nextval('public.performer_follows_id_seq'),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  performer_username text NOT NULL,
  followed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, performer_username)
);

CREATE TABLE IF NOT EXISTS public.saved_videos (
  id integer PRIMARY KEY DEFAULT nextval('public.saved_videos_id_seq'),
  user_id text NOT NULL,
  recording_id text NOT NULL,
  metadata text,
  saved_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, recording_id)
);

CREATE TABLE IF NOT EXISTS public.watch_later_items (
  id integer PRIMARY KEY DEFAULT nextval('public.watch_later_items_id_seq'),
  user_id text NOT NULL,
  recording_id text NOT NULL,
  metadata text,
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, recording_id)
);

CREATE TABLE IF NOT EXISTS public.watch_history (
  id integer PRIMARY KEY DEFAULT nextval('public.watch_history_id_seq'),
  user_id text NOT NULL,
  recording_id text NOT NULL,
  metadata text,
  watched_at timestamptz NOT NULL DEFAULT now(),
  progress_seconds integer NOT NULL DEFAULT 0,
  duration_seconds integer,
  progress integer NOT NULL DEFAULT 0,
  last_position_ms bigint NOT NULL DEFAULT 0,
  total_watch_ms bigint NOT NULL DEFAULT 0,
  UNIQUE (user_id, recording_id)
);

CREATE TABLE IF NOT EXISTS public.user_collections (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.user_collection_items (
  id integer PRIMARY KEY DEFAULT nextval('public.user_collection_items_id_seq'),
  collection_id text NOT NULL REFERENCES public.user_collections(id) ON DELETE CASCADE,
  recording_id text NOT NULL,
  metadata text,
  added_at timestamptz NOT NULL DEFAULT now(),
  position integer NOT NULL DEFAULT 0,
  UNIQUE (collection_id, recording_id)
);

CREATE TABLE IF NOT EXISTS public.user_notifications (
  id integer PRIMARY KEY DEFAULT nextval('public.user_notifications_id_seq'),
  user_id text NOT NULL,
  type text NOT NULL,
  message text NOT NULL,
  related_id text,
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.user_notification_preferences (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  new_recordings boolean NOT NULL DEFAULT true,
  stream_live boolean NOT NULL DEFAULT true,
  daily_digest boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.user_premium (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  premium_until timestamptz,
  daily_ads_watched integer NOT NULL DEFAULT 0,
  last_ad_watched_date date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.premium_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'nowpayments',
  provider_session_id text UNIQUE,
  amount text,
  currency text,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ad_creatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slot text NOT NULL,
  kind text NOT NULL DEFAULT 'url',
  content text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ad_settings (
  id integer PRIMARY KEY DEFAULT 1,
  config jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.site_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.edge_cache (
  key text PRIMARY KEY,
  data jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS public.activity_events (
  id text PRIMARY KEY,
  name varchar(64) NOT NULL,
  value double precision,
  path varchar(256),
  ts bigint,
  meta jsonb,
  created_at timestamptz DEFAULT now()
);

-- Seed default settings
INSERT INTO public.site_settings (key, value) VALUES
  ('ads_enabled', 'true'::jsonb),
  ('maintenance_mode', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.ad_settings (id, config) VALUES (1, '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- ── 4. Indexes ───────────────────────────────────────────────────────────────

-- Core Fleet Indexes
CREATE INDEX IF NOT EXISTS idx_nodes_status ON public.nodes(status);
CREATE INDEX IF NOT EXISTS idx_nodes_heartbeat ON public.nodes(last_heartbeat);
CREATE INDEX IF NOT EXISTS idx_nodes_session_deadline ON public.nodes(session_deadline);

CREATE INDEX IF NOT EXISTS idx_ca_last_recorded ON public.channel_assignments(last_recorded_at);
CREATE INDEX IF NOT EXISTS idx_ca_node_status_live ON public.channel_assignments(assigned_node, status, is_live);
CREATE INDEX IF NOT EXISTS idx_ca_status_heartbeat ON public.channel_assignments(status, last_heartbeat);

CREATE INDEX IF NOT EXISTS idx_channels_created_at ON public.channels(created_at);

CREATE INDEX IF NOT EXISTS idx_channel_logs_username_created ON public.channel_logs(username, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_channel_logs_created ON public.channel_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_channel_logs_level_created ON public.channel_logs(log_level, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_recordings_channel_id ON public.recordings(channel_id);
CREATE INDEX IF NOT EXISTS idx_recordings_instance ON public.recordings(instance_id);
CREATE INDEX IF NOT EXISTS idx_recordings_thumb_attempt_at ON public.recordings(thumb_attempt_at);
CREATE INDEX IF NOT EXISTS recordings_timestamp_id_desc_idx ON public.recordings(timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS recordings_timestamp_id_asc_idx ON public.recordings(timestamp ASC, id ASC);
CREATE INDEX IF NOT EXISTS recordings_username_timestamp_id_desc_idx ON public.recordings(username, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS recordings_viewers_id_desc_idx ON public.recordings(viewers DESC, id DESC);
CREATE INDEX IF NOT EXISTS recordings_filesize_id_desc_idx ON public.recordings(filesize DESC, id DESC);
CREATE INDEX IF NOT EXISTS recordings_gender_timestamp_id_desc_idx ON public.recordings(gender, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS recordings_gender_viewers_id_desc_idx ON public.recordings(gender, viewers DESC, id DESC);
CREATE INDEX IF NOT EXISTS recordings_resolution_timestamp_id_desc_idx ON public.recordings(resolution, timestamp DESC, id DESC);

-- Trigram & GIN search acceleration
CREATE INDEX IF NOT EXISTS recordings_username_trgm_idx ON public.recordings USING gin(username gin_trgm_ops);
CREATE INDEX IF NOT EXISTS recordings_filename_trgm_idx ON public.recordings USING gin(filename gin_trgm_ops);
CREATE INDEX IF NOT EXISTS recordings_room_title_trgm_idx ON public.recordings USING gin(room_title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS recordings_tags_gin_idx ON public.recordings USING gin(tags);

CREATE INDEX IF NOT EXISTS idx_upload_links_host ON public.upload_links(host);
CREATE INDEX IF NOT EXISTS idx_upload_links_instance ON public.upload_links(instance_id);

CREATE INDEX IF NOT EXISTS idx_upload_journal_hash ON public.upload_journal(file_hash);
CREATE INDEX IF NOT EXISTS idx_upload_journal_status ON public.upload_journal(status);

CREATE INDEX IF NOT EXISTS idx_preview_images_instance ON public.preview_images(instance_id);
CREATE INDEX IF NOT EXISTS idx_preview_images_recording_id ON public.preview_images(recording_id);

CREATE INDEX IF NOT EXISTS idx_disk_usage_recorded_at ON public.disk_usage(recorded_at DESC);

-- User, Ads & Cache Indexes
CREATE INDEX IF NOT EXISTS idx_ad_creatives_slot ON public.ad_creatives(slot);
CREATE INDEX IF NOT EXISTS edge_cache_expires_at_idx ON public.edge_cache(expires_at);
CREATE INDEX IF NOT EXISTS idx_pool_autopilot_gender ON public.pool_autopilot(gender);
CREATE INDEX IF NOT EXISTS idx_premium_purchases_user ON public.premium_purchases(user_id);
CREATE INDEX IF NOT EXISTS idx_performer_follows_user_followed ON public.performer_follows(user_id, followed_at DESC);
CREATE INDEX IF NOT EXISTS comments_recording_created_at_desc_idx ON public.comments(recording_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_recording ON public.comments(recording_id);
CREATE INDEX IF NOT EXISTS comment_likes_comment_session_idx ON public.comment_likes(comment_id, session_id);
CREATE INDEX IF NOT EXISTS idx_comment_likes_comment ON public.comment_likes(comment_id);
CREATE INDEX IF NOT EXISTS idx_reactions_recording ON public.reactions(recording_id);
CREATE INDEX IF NOT EXISTS reactions_recording_type_idx ON public.reactions(recording_id, type);
CREATE INDEX IF NOT EXISTS idx_collection_items_collection ON public.user_collection_items(collection_id);
CREATE INDEX IF NOT EXISTS user_collection_items_collection_position_idx ON public.user_collection_items(collection_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_collections_user ON public.user_collections(user_id);
CREATE INDEX IF NOT EXISTS user_collections_created_at_desc_idx ON public.user_collections(created_at DESC);
CREATE INDEX IF NOT EXISTS user_collections_user_created_at_desc_idx ON public.user_collections(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_watch_history_user ON public.watch_history(user_id);
CREATE INDEX IF NOT EXISTS idx_watch_history_continue ON public.watch_history(user_id, watched_at DESC);
CREATE INDEX IF NOT EXISTS idx_watch_history_stats ON public.watch_history(user_id, total_watch_ms);
DROP INDEX IF EXISTS public.watch_history_user_watched_at_desc_idx;
CREATE INDEX IF NOT EXISTS idx_watch_later_user ON public.watch_later_items(user_id);
CREATE INDEX IF NOT EXISTS watch_later_user_added_at_asc_idx ON public.watch_later_items(user_id, added_at ASC);

-- ── 5. Views ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW public.channel_statistics
WITH (security_invoker = true)
AS
SELECT c.username,
    c.is_paused,
    count(r.id) AS total_recordings,
    sum(r.filesize) AS total_filesize_bytes,
    max(r."timestamp") AS last_recording_at,
    avg(r.viewers) AS avg_viewers,
    c.created_at,
    c.updated_at
   FROM (channels c
     LEFT JOIN recordings r ON (((c.username)::text = (r.username)::text)))
  GROUP BY c.id, c.username, c.is_paused, c.created_at, c.updated_at;;

CREATE OR REPLACE VIEW public.linked_recordings
WITH (security_invoker = true)
AS
SELECT r.id,
    r.channel_id,
    r.username,
    r.filename,
    r."timestamp",
    r.room_title,
    r.tags,
    r.viewers,
    r.resolution,
    r.framerate,
    r.filesize,
    r.duration,
    r.gender,
    r.thumbnail_url,
    r.sprite_url,
    r.embed_url,
    r.preview_url,
    r.sprite_vtt_url,
    r.instance_id,
    r.created_at,
    r.updated_at,
    (link_data.link_map)::json AS links
   FROM (recordings r
     JOIN LATERAL ( SELECT jsonb_object_agg(ul.host, ul.url) AS link_map
           FROM upload_links ul
          WHERE ((ul.recording_id = r.id) AND (ul.host IS NOT NULL))) link_data ON ((link_data.link_map IS NOT NULL)));;

CREATE OR REPLACE VIEW public.recordings_with_links
WITH (security_invoker = true)
AS
SELECT r.id,
    r.channel_id,
    r.username,
    r.filename,
    r."timestamp",
    r.room_title,
    r.tags,
    r.viewers,
    r.resolution,
    r.framerate,
    r.filesize,
    r.duration,
    r.gender,
    r.thumbnail_url,
    r.sprite_url,
    r.embed_url,
    r.preview_url,
    r.sprite_vtt_url,
    r.instance_id,
    r.created_at,
    r.updated_at,
    (link_data.link_map)::json AS links
   FROM (recordings r
     LEFT JOIN LATERAL ( SELECT jsonb_object_agg(ul.host, ul.url) AS link_map
           FROM upload_links ul
          WHERE ((ul.recording_id = r.id) AND (ul.host IS NOT NULL))) link_data ON (true));;

-- ── 6. Functions & Triggers ──────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.try_parse_jsonb(p_text text);
CREATE OR REPLACE FUNCTION public.try_parse_jsonb(p_text text)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN NULL;
  END IF;
  RETURN p_text::jsonb;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$function$;

DROP FUNCTION IF EXISTS public.check_caller_role();
CREATE OR REPLACE FUNCTION public.check_caller_role()
 RETURNS jsonb
 LANGUAGE sql
 SET search_path = public, pg_temp
AS $function$SELECT jsonb_build_object('user', current_user);$function$;

DROP FUNCTION IF EXISTS public.claim_channels(p_node_id text, p_limit integer);
CREATE OR REPLACE FUNCTION public.claim_channels(p_node_id text, p_limit integer)
 RETURNS SETOF channel_assignments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_budget int;
  v_load int;
  v_target int;
BEGIN
  v_target := public.fair_share_target(p_node_id);
  SELECT count(*) INTO v_load FROM public.channel_assignments WHERE assigned_node = p_node_id;
  v_budget := least(p_limit, greatest(0, v_target - v_load));
  IF v_budget <= 0 THEN RETURN; END IF;

  RETURN QUERY
  WITH to_claim AS (
    SELECT username, site
      FROM public.channel_assignments
     WHERE assigned_node IS NULL
     ORDER BY is_live DESC, last_heartbeat ASC NULLS FIRST
     LIMIT v_budget
       FOR UPDATE SKIP LOCKED
  )
  UPDATE public.channel_assignments ca
     SET assigned_node  = p_node_id,
         assigned_at    = now(),
         status         = 'claimed',
         last_heartbeat = now()
    FROM to_claim tc
   WHERE ca.username = tc.username AND ca.site = tc.site
  RETURNING ca.*;
END;
$function$;

DROP FUNCTION IF EXISTS public.claim_controller_lease(p_node_id text, p_ttl integer);
CREATE OR REPLACE FUNCTION public.claim_controller_lease(p_node_id text, p_ttl integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  updated int;
BEGIN
  UPDATE public.controller_lease
     SET node_id     = p_node_id,
         acquired_at = now(),
         expires_at  = now() + (p_ttl || ' seconds')::interval
   WHERE id = 1
     AND (expires_at < now() OR node_id = p_node_id);
  GET DIAGNOSTICS updated = ROW_COUNT;

  IF updated = 0 THEN
    INSERT INTO public.controller_lease (id, node_id, expires_at)
    VALUES (1, p_node_id, now() + (p_ttl || ' seconds')::interval)
    ON CONFLICT (id) DO NOTHING;
    SELECT count(*) INTO updated
      FROM public.controller_lease
     WHERE id = 1 AND node_id = p_node_id AND expires_at > now();
    RETURN updated > 0;
  END IF;
  RETURN true;
END;
$function$;

DROP FUNCTION IF EXISTS public.claim_live_channels(p_node_id text, p_limit integer);
CREATE OR REPLACE FUNCTION public.claim_live_channels(p_node_id text, p_limit integer)
 RETURNS SETOF channel_assignments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_budget int;
  v_load int;
  v_target int;
BEGIN
  v_target := public.fair_share_target(p_node_id);
  SELECT count(*) INTO v_load FROM public.channel_assignments WHERE assigned_node = p_node_id;
  v_budget := least(p_limit, greatest(0, v_target - v_load));
  IF v_budget <= 0 THEN RETURN; END IF;

  RETURN QUERY
  WITH to_claim AS (
    SELECT username, site
      FROM public.channel_assignments
     WHERE assigned_node IS NULL AND is_live = true
     ORDER BY last_heartbeat ASC NULLS FIRST
     LIMIT v_budget
       FOR UPDATE SKIP LOCKED
  )
  UPDATE public.channel_assignments ca
     SET assigned_node  = p_node_id,
         assigned_at    = now(),
         status         = 'claimed',
         last_heartbeat = now()
    FROM to_claim tc
   WHERE ca.username = tc.username AND ca.site = tc.site
  RETURNING ca.*;
END;
$function$;

DROP FUNCTION IF EXISTS public.claim_offline_channels(p_node_id text, p_limit integer);
CREATE OR REPLACE FUNCTION public.claim_offline_channels(p_node_id text, p_limit integer)
 RETURNS SETOF channel_assignments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_budget int;
  v_load int;
  v_target int;
BEGIN
  v_target := public.fair_share_target(p_node_id);
  SELECT count(*) INTO v_load FROM public.channel_assignments WHERE assigned_node = p_node_id;
  v_budget := least(p_limit, greatest(0, v_target - v_load));
  IF v_budget <= 0 THEN RETURN; END IF;

  RETURN QUERY
  WITH to_claim AS (
    SELECT username, site
      FROM public.channel_assignments
     WHERE assigned_node IS NULL AND is_live = false
     ORDER BY last_heartbeat ASC NULLS FIRST
     LIMIT v_budget
       FOR UPDATE SKIP LOCKED
  )
  UPDATE public.channel_assignments ca
     SET assigned_node  = p_node_id,
         assigned_at    = now(),
         status         = 'claimed',
         last_heartbeat = now()
    FROM to_claim tc
   WHERE ca.username = tc.username AND ca.site = tc.site
  RETURNING ca.*;
END;
$function$;

DROP FUNCTION IF EXISTS public.claim_premium_reward(integer);

DROP FUNCTION IF EXISTS public.claim_premium_reward(p_user_id uuid, p_cooldown_s integer, p_target integer);
CREATE OR REPLACE FUNCTION public.claim_premium_reward(p_user_id uuid, p_cooldown_s integer, p_target integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_row         public.user_premium;
  v_now         timestamptz := now();
  v_today       date        := current_date;
  v_granted     boolean     := false;
  v_cooldown_ms integer     := 0;
BEGIN
  -- Ensure a row exists so SELECT ... FOR UPDATE has something to lock.
  INSERT INTO public.user_premium (user_id, created_at, updated_at)
  VALUES (p_user_id, v_now, v_now)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT * INTO v_row
  FROM public.user_premium
  WHERE user_id = p_user_id
  FOR UPDATE;

  -- Cooldown gate (rejects early unless it's already expired).
  IF v_row.last_rewarded_at IS NOT NULL AND p_cooldown_s > 0 THEN
    v_cooldown_ms := GREATEST(
      0,
      p_cooldown_s * 1000 - (EXTRACT(EPOCH FROM (v_now - v_row.last_rewarded_at))::integer) * 1000
    );
    IF v_cooldown_ms > 0 THEN
      RETURN jsonb_build_object(
        'granted',             false,
        'cooldown_ms',         v_cooldown_ms,
        'already_granted_today', false,
        'ads_viewed_today',    v_row.ads_seen_count,
        'ads_target',          p_target,
        'premium_until',       v_row.premium_expires_at,
        'is_premium',          v_row.premium_expires_at > v_now
      );
    END IF;
  END IF;

  -- Roll the daily window when the date changes.
  IF v_row.ads_seen_date IS DISTINCT FROM v_today THEN
    v_row.ads_seen_date      := v_today;
    v_row.ads_seen_count     := 0;
    v_row.last_granted_date  := NULL;
  END IF;

  -- DAILY GRANT CAP: if the user already received a reward today, refuse.
  IF v_row.last_granted_date = v_today THEN
    RETURN jsonb_build_object(
      'granted',             false,
      'cooldown_ms',         0,
      'already_granted_today', true,
      'ads_viewed_today',    v_row.ads_seen_count,
      'ads_target',          p_target,
      'premium_until',       v_row.premium_expires_at,
      'is_premium',          v_row.premium_expires_at > v_now
    );
  END IF;

  v_row.ads_seen_count  := v_row.ads_seen_count + 1;
  v_row.last_rewarded_at := v_now;

  -- Grant: extend from the later of "now" and the existing expiry so stacking
  -- never shortens a current subscription, then reset the daily counter.
  IF p_target > 0 AND v_row.ads_seen_count >= p_target THEN
    v_row.premium_expires_at := GREATEST(v_now, COALESCE(v_row.premium_expires_at, v_now)) + interval '1 day';
    v_row.ads_seen_count     := 0;
    v_row.last_granted_date  := v_today;
    v_granted                := true;
  END IF;

  UPDATE public.user_premium
  SET premium_expires_at = v_row.premium_expires_at,
      ads_seen_date      = v_row.ads_seen_date,
      ads_seen_count     = v_row.ads_seen_count,
      last_rewarded_at   = v_row.last_rewarded_at,
      last_granted_date  = v_row.last_granted_date,
      updated_at         = v_now
  WHERE user_id = p_user_id;

  RETURN jsonb_build_object(
    'granted',             v_granted,
    'cooldown_ms',         v_cooldown_ms,
    'already_granted_today', false,
    'ads_viewed_today',    v_row.ads_seen_count,
    'ads_target',          p_target,
    'premium_until',       v_row.premium_expires_at,
    'is_premium',          v_row.premium_expires_at > v_now
  );
END;
$function$;

DROP FUNCTION IF EXISTS public.claim_specific_channel(p_username text, p_site text, p_node_id text);
CREATE OR REPLACE FUNCTION public.claim_specific_channel(p_username text, p_site text, p_node_id text)
 RETURNS SETOF channel_assignments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  UPDATE public.channel_assignments
     SET assigned_node  = p_node_id,
         assigned_at    = now(),
         status         = 'claimed',
         last_heartbeat = now()
   WHERE username = p_username
     AND site = p_site
     AND assigned_node IS NULL
  RETURNING *;
END;
$function$;

DROP FUNCTION IF EXISTS public.custom_access_token_hook(event jsonb);
CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
  declare
    claims jsonb;
    user_id uuid;
  begin
    -- Fetch the user ID from the event
    user_id := (event->>'user_id')::uuid;

    -- Start from the claims the event already carries
    claims := event->'claims';

    -- ── Custom claims go here ─────────────────────────────────────────
    -- e.g. claims := claims || jsonb_build_object('app_role', 'member');
    -- ──────────────────────────────────────────────────────────────────

    -- Return the modified claims in the format GoTrue expects
    return jsonb_build_object('claims', claims);
  end;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_fair_share_claim()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_target int;
  v_load int;
  v_coldest text;
BEGIN
  IF NEW.assigned_node IS NULL OR NEW.assigned_node = OLD.assigned_node THEN
    RETURN NEW;
  END IF;

  v_target := public.fair_share_target(NEW.assigned_node);

  SELECT count(*) INTO v_load
    FROM public.channel_assignments
   WHERE assigned_node = NEW.assigned_node;

  IF v_load >= v_target THEN
    SELECT node_id INTO v_coldest
      FROM public.nodes n
      LEFT JOIN (SELECT assigned_node, count(*) AS cnt FROM public.channel_assignments GROUP BY assigned_node) c ON c.assigned_node = n.node_id
     WHERE n.status = 'online' AND n.last_heartbeat > now() - interval '2 minutes'
     ORDER BY coalesce(c.cnt, 0) ASC LIMIT 1;
    IF v_coldest IS NOT NULL AND v_coldest <> NEW.assigned_node THEN
      NEW.assigned_node := v_coldest;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP FUNCTION IF EXISTS public.fair_share_target(p_node_id text);
CREATE OR REPLACE FUNCTION public.fair_share_target(p_node_id text)
 RETURNS integer
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_nodes int;
  v_channels int;
BEGIN
  SELECT count(*) INTO v_nodes
    FROM public.nodes
   WHERE status = 'online'
     AND last_heartbeat > now() - interval '2 minutes';
  IF v_nodes <= 0 THEN v_nodes := 1; END IF;

  SELECT count(*) INTO v_channels FROM public.channel_assignments;
  RETURN ceil(v_channels::numeric / v_nodes::numeric)::int;
END;
$function$;

DROP FUNCTION IF EXISTS public.get_admin_stats();
CREATE OR REPLACE FUNCTION public.get_admin_stats()
 RETURNS TABLE(users bigint, recordings bigint, performers bigint, request_total bigint, request_pending bigint, request_approved bigint, request_rejected bigint, request_done bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT
    (SELECT count(*)::bigint FROM public.user_profiles),
    (SELECT count(*)::bigint FROM public.recordings),
    (SELECT count(DISTINCT username)::bigint
       FROM public.linked_recordings
      WHERE username IS NOT NULL AND username <> ''),
    (SELECT count(*)::bigint FROM public.requests),
    (SELECT count(*)::bigint FROM public.requests WHERE status = 'pending'),
    (SELECT count(*)::bigint FROM public.requests WHERE status = 'approved'),
    (SELECT count(*)::bigint FROM public.requests WHERE status = 'rejected'),
    (SELECT count(*)::bigint FROM public.requests WHERE status = 'done');
$function$;

DROP FUNCTION IF EXISTS public.get_comment_feed(p_recording_id text, p_sort text, p_offset integer, p_limit integer, p_session_id text);
CREATE OR REPLACE FUNCTION public.get_comment_feed(p_recording_id text, p_sort text DEFAULT 'new'::text, p_offset integer DEFAULT 0, p_limit integer DEFAULT NULL::integer, p_session_id text DEFAULT NULL::text)
 RETURNS TABLE(id integer, recording_id text, parent_id integer, author text, content text, deleted boolean, created_at timestamp with time zone, likes bigint, user_liked boolean, total bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH target_comments AS MATERIALIZED (
    SELECT
      c.id,
      c.recording_id,
      c.parent_id,
      c.author,
      c.content,
      c.deleted,
      c.created_at
    FROM public.comments AS c
    WHERE c.recording_id = p_recording_id
  ),
  comment_totals AS (
    SELECT count(*)::bigint AS total
    FROM target_comments
  ),
  comment_likes AS (
    SELECT
      cl.comment_id,
      count(*)::bigint AS like_count,
      coalesce(bool_or(cl.session_id = p_session_id), false) AS user_liked
    FROM public.comment_likes AS cl
    JOIN target_comments AS tc ON tc.id = cl.comment_id
    GROUP BY cl.comment_id
  ),
  ranked AS (
    SELECT
      tc.*,
      coalesce(cl.like_count, 0)::bigint AS likes,
      coalesce(cl.user_liked, false) AS user_liked,
      totals.total
    FROM target_comments AS tc
    CROSS JOIN comment_totals AS totals
    LEFT JOIN comment_likes AS cl ON cl.comment_id = tc.id
  )
  SELECT
    ranked.id,
    ranked.recording_id,
    ranked.parent_id,
    ranked.author,
    ranked.content,
    ranked.deleted,
    ranked.created_at,
    ranked.likes,
    ranked.user_liked,
    ranked.total
  FROM ranked
  ORDER BY
    (ranked.parent_id IS NOT NULL) ASC,
    CASE WHEN p_sort = 'top' THEN ranked.likes END DESC NULLS LAST,
    CASE WHEN p_sort = 'old' THEN ranked.created_at END ASC NULLS LAST,
    CASE WHEN p_sort IS DISTINCT FROM 'old' THEN ranked.created_at END DESC NULLS LAST,
    ranked.id ASC
  OFFSET greatest(coalesce(p_offset, 0), 0)
  LIMIT p_limit;
$function$;

DROP FUNCTION IF EXISTS public.get_comment_like_stats(p_comment_id integer, p_session_id text);
CREATE OR REPLACE FUNCTION public.get_comment_like_stats(p_comment_id integer, p_session_id text)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT json_build_object(
    'likes', (SELECT count(*)::bigint FROM public.comment_likes WHERE comment_id = p_comment_id),
    'has_liked', (SELECT count(*) > 0 FROM public.comment_likes WHERE comment_id = p_comment_id AND session_id = p_session_id)
  );
$function$;

DROP FUNCTION IF EXISTS public.get_comment_like_stats(p_comment_ids integer[], p_session_id text);
CREATE OR REPLACE FUNCTION public.get_comment_like_stats(p_comment_ids integer[], p_session_id text DEFAULT NULL::text)
 RETURNS TABLE(comment_id integer, like_count bigint, user_liked boolean)
 LANGUAGE sql
 STABLE SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT
    requested.comment_id,
    count(cl.comment_id)::bigint AS like_count,
    coalesce(bool_or(cl.session_id = p_session_id), false) AS user_liked
  FROM unnest(coalesce(p_comment_ids, ARRAY[]::integer[])) AS requested(comment_id)
  LEFT JOIN public.comment_likes AS cl
    ON cl.comment_id = requested.comment_id
  GROUP BY requested.comment_id;
$function$;

DROP FUNCTION IF EXISTS public.get_performer_stats();
CREATE OR REPLACE FUNCTION public.get_performer_stats()
 RETURNS TABLE(username text, recording_count bigint, gender text, latest_timestamp timestamp with time zone, latest_thumbnail text, sprite_url text, pick_id uuid)
 LANGUAGE sql
 STABLE SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH active_recordings AS MATERIALIZED (
    SELECT
      r.id,
      r.username,
      r.gender::text AS gender,
      r.timestamp,
      r.thumbnail_url,
      r.sprite_url
    FROM public.recordings_with_links AS r
    WHERE r.links IS NOT NULL
      AND r.username IS NOT NULL
      AND r.username <> ''
  ),
  performer_counts AS (
    SELECT
      username,
      count(*)::bigint AS recording_count,
      (array_agg(gender ORDER BY timestamp DESC NULLS LAST, id DESC)
        FILTER (WHERE gender IS NOT NULL))[1] AS gender,
      max(timestamp) AS latest_timestamp
    FROM active_recordings
    GROUP BY username
  ),
  preferred_rows AS (
    SELECT DISTINCT ON (username)
      username,
      id AS pick_id,
      thumbnail_url AS latest_thumbnail,
      sprite_url
    FROM active_recordings
    ORDER BY username, timestamp DESC NULLS LAST, id DESC
  )
  SELECT
    pc.username,
    pc.recording_count,
    pc.gender,
    pc.latest_timestamp,
    pr.latest_thumbnail,
    pr.sprite_url,
    pr.pick_id
  FROM performer_counts pc
  JOIN preferred_rows pr ON pr.username = pc.username;
$function$;

DROP FUNCTION IF EXISTS public.get_reaction_counts(p_recording_id text);
CREATE OR REPLACE FUNCTION public.get_reaction_counts(p_recording_id text)
 RETURNS TABLE(likes bigint, dislikes bigint)
 LANGUAGE sql
 STABLE SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT
    count(*) FILTER (WHERE r.type = 'like')::bigint AS likes,
    count(*) FILTER (WHERE r.type = 'dislike')::bigint AS dislikes
  FROM public.reactions AS r
  WHERE r.recording_id = p_recording_id;
$function$;

DROP FUNCTION IF EXISTS public.get_site_stats();
CREATE OR REPLACE FUNCTION public.get_site_stats()
 RETURNS TABLE(total_recordings bigint, total_performers bigint, total_tags bigint, total_size_bytes bigint, newest_recording timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH active_recordings AS MATERIALIZED (
    SELECT username, tags, filesize, "timestamp"
    FROM public.linked_recordings
  ),
  recording_stats AS (
    SELECT
      count(*)::bigint AS total_recordings,
      count(DISTINCT username)::bigint AS total_performers,
      coalesce(sum(filesize), 0)::bigint AS total_size_bytes,
      max("timestamp") AS newest_recording
    FROM active_recordings
  ),
  tag_stats AS (
    SELECT count(DISTINCT tag)::bigint AS total_tags
    FROM active_recordings AS r
    CROSS JOIN LATERAL unnest(r.tags) AS t(tag)
    WHERE tag IS NOT NULL AND tag <> ''
  )
  SELECT
    r.total_recordings,
    r.total_performers,
    t.total_tags,
    r.total_size_bytes,
    r.newest_recording
  FROM recording_stats AS r
  CROSS JOIN tag_stats AS t;
$function$;

DROP FUNCTION IF EXISTS public.get_tag_counts();
CREATE OR REPLACE FUNCTION public.get_tag_counts()
 RETURNS TABLE(tag text, count bigint)
 LANGUAGE sql
 STABLE SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT tag, count(*)::bigint AS count
  FROM public.recordings_with_links, unnest(tags) AS tag
  WHERE links IS NOT NULL AND tag IS NOT NULL AND tag <> ''
  GROUP BY tag
  ORDER BY count DESC;
$function$;

DROP FUNCTION IF EXISTS public.get_user_history_stats(p_user_id text);
CREATE OR REPLACE FUNCTION public.get_user_history_stats(p_user_id text)
 RETURNS TABLE(total_watch_ms double precision, total_videos bigint, completed_videos bigint, avg_progress integer, top_performers jsonb, day_buckets jsonb, hour_buckets jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH user_items AS MATERIALIZED (
    SELECT
      coalesce(h.progress, 0) AS progress,
      coalesce(h.total_watch_ms, 0)::double precision AS watch_ms,
      public.try_parse_jsonb(h.metadata::text) AS metadata_json,
      h.watched_at
    FROM public.watch_history AS h
    WHERE h.user_id::text = p_user_id::text
  ),
  summary AS (
    SELECT
      coalesce(sum(watch_ms), 0)::double precision AS total_watch_ms,
      count(*)::bigint AS total_videos,
      count(*) FILTER (WHERE progress >= 100)::bigint AS completed_videos,
      coalesce(round(avg(progress)), 0)::integer AS avg_progress
    FROM user_items
  ),
  performer_stats AS (
    SELECT
      coalesce(metadata_json ->> 'username', 'unknown') AS username,
      count(*)::bigint AS video_count,
      coalesce(sum(watch_ms), 0)::double precision AS watch_ms
    FROM user_items
    GROUP BY coalesce(metadata_json ->> 'username', 'unknown')
    ORDER BY video_count DESC, username ASC
    LIMIT 10
  ),
  day_stats AS (
    SELECT
      extract(dow FROM watched_at AT TIME ZONE 'UTC')::integer AS bucket,
      sum(watch_ms)::double precision AS watch_ms
    FROM user_items
    WHERE watched_at >= now() - interval '30 days'
    GROUP BY 1
  ),
  hour_stats AS (
    SELECT
      extract(hour FROM watched_at AT TIME ZONE 'UTC')::integer AS bucket,
      sum(watch_ms)::double precision AS watch_ms
    FROM user_items
    WHERE watched_at >= now() - interval '30 days'
    GROUP BY 1
  )
  SELECT
    s.total_watch_ms,
    s.total_videos,
    s.completed_videos,
    s.avg_progress,
    coalesce(
      (SELECT jsonb_agg(jsonb_build_object(
        'username', p.username,
        'count', p.video_count,
        'watchMs', p.watch_ms
      ) ORDER BY p.video_count DESC, p.username ASC) FROM performer_stats AS p),
      '[]'::jsonb
    ) AS top_performers,
    (SELECT jsonb_agg(coalesce(d.watch_ms, 0) ORDER BY days.n)
     FROM generate_series(0, 6) AS days(n)
     LEFT JOIN day_stats AS d ON d.bucket = days.n) AS day_buckets,
    (SELECT jsonb_agg(coalesce(h.watch_ms, 0) ORDER BY hours.n)
     FROM generate_series(0, 23) AS hours(n)
     LEFT JOIN hour_stats AS h ON h.bucket = hours.n) AS hour_buckets
  FROM summary AS s;
$function$;

DROP FUNCTION IF EXISTS public.increment_viewer_count(p_recording_id uuid);
CREATE OR REPLACE FUNCTION public.increment_viewer_count(p_recording_id uuid)
 RETURNS bigint
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  UPDATE public.recordings
  SET viewers = COALESCE(viewers, 0) + 1
  WHERE id = p_recording_id
  RETURNING COALESCE(viewers, 0)::bigint;
$function$;

DROP FUNCTION IF EXISTS public.mark_channel_recording(p_username text, p_site text);
CREATE OR REPLACE FUNCTION public.mark_channel_recording(p_username text, p_site text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.channel_assignments
     SET status           = 'recording',
         last_recorded_at = now(),
         last_heartbeat   = now(),
         updated_at       = now()
   WHERE username = p_username AND site = p_site;
END;
$function$;

CREATE OR REPLACE FUNCTION public.notify_requesters_on_upload()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_username text;
BEGIN
  SELECT r.username INTO v_username
    FROM public.recordings r
   WHERE r.id = NEW.recording_id;

  IF v_username IS NULL OR v_username = '' THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.user_notifications (user_id, type, message, related_id)
  SELECT
    req.user_id,
    'stream_available',
    format('A requested stream for %s is now available to watch!', v_username),
    NEW.recording_id::text
  FROM public.requests req
  WHERE lower(req.performer_username) = lower(v_username)
    AND req.status IN ('pending', 'approved');

  INSERT INTO public.user_notifications (user_id, type, message, related_id)
  SELECT
    pf.user_id::text,
    'followed_performer_upload',
    format('%s just uploaded a new stream recording!', v_username),
    NEW.recording_id::text
  FROM public.performer_follows pf
  WHERE lower(pf.performer_username) = lower(v_username);

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.protect_live_owner_assignment()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_alive boolean;
BEGIN
  IF OLD.assigned_node IS NULL OR NEW.assigned_node IS NULL OR OLD.assigned_node = NEW.assigned_node THEN
    RETURN NEW;
  END IF;

  SELECT (status = 'online' AND last_heartbeat > now() - interval '2 minutes')
    INTO v_alive
    FROM public.nodes
   WHERE node_id = OLD.assigned_node;

  IF v_alive IS TRUE AND (OLD.status = 'recording' OR OLD.is_live = TRUE) THEN
    NEW.assigned_node := OLD.assigned_node;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.protect_recording_assignment()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status = 'recording' AND OLD.assigned_node IS DISTINCT FROM NEW.assigned_node THEN
    NEW.assigned_node := OLD.assigned_node;
  END IF;
  RETURN NEW;
END;
$function$;

DROP FUNCTION IF EXISTS public.reassign_channel(p_username text, p_site text, p_from_node text, p_to_node text);
CREATE OR REPLACE FUNCTION public.reassign_channel(p_username text, p_site text, p_from_node text, p_to_node text)
 RETURNS SETOF boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  UPDATE public.channel_assignments
     SET assigned_node = p_to_node,
         status        = 'claimed',
         assigned_at   = now(),
         updated_at    = now()
   WHERE username      = p_username
     AND site          = p_site
     AND assigned_node = p_from_node
     AND status        <> 'recording'
  RETURNING true;
END;
$function$;

DROP FUNCTION IF EXISTS public.reclaim_node_channels(p_node_id text);
CREATE OR REPLACE FUNCTION public.reclaim_node_channels(p_node_id text)
 RETURNS TABLE(reclaimed integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  n int;
BEGIN
  UPDATE public.channel_assignments
     SET assigned_node = NULL,
         status        = 'unassigned',
         updated_at    = now()
   WHERE assigned_node = p_node_id
     AND status       <> 'recording';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN QUERY SELECT n;
END;
$function$;

DROP FUNCTION IF EXISTS public.recordings_without_upload_links();
CREATE OR REPLACE FUNCTION public.recordings_without_upload_links()
 RETURNS TABLE(filename text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT r.filename::text
    FROM public.recordings r
    LEFT JOIN public.upload_links ul ON ul.recording_id = r.id
   WHERE ul.id IS NULL
   GROUP BY r.filename;
$function$;

DROP FUNCTION IF EXISTS public.release_controller_lease(p_node_id text);
CREATE OR REPLACE FUNCTION public.release_controller_lease(p_node_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.controller_lease
     SET expires_at = now() - interval '1 second'
   WHERE node_id = p_node_id;
END;
$function$;

DROP FUNCTION IF EXISTS public.reorder_collection_items(p_collection_id text, p_recording_ids text[]);
CREATE OR REPLACE FUNCTION public.reorder_collection_items(p_collection_id text, p_recording_ids text[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_user text;
  v_caller text;
  v_updated integer := 0;
  rec record;
BEGIN
  v_caller := (auth.uid())::text;
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  SELECT user_id INTO v_user
  FROM public.user_collections
  WHERE id = p_collection_id;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'collection not found';
  END IF;
  IF v_user <> v_caller THEN
    RAISE EXCEPTION 'not permitted';
  END IF;

  IF p_recording_ids IS NULL OR cardinality(p_recording_ids) = 0 THEN
    RAISE EXCEPTION 'recording_ids required';
  END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(p_recording_ids) x
    GROUP BY x
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'duplicate recording ids in payload';
  END IF;

  FOR rec IN
    SELECT i, x FROM unnest(p_recording_ids) WITH ORDINALITY AS t(x, i)
  LOOP
    UPDATE public.user_collection_items
       SET position = rec.i - 1
     WHERE collection_id = p_collection_id
       AND recording_id = rec.x;
    v_updated := v_updated + 1;
  END LOOP;

  UPDATE public.user_collections
     SET updated_at = now()
   WHERE id = p_collection_id;

  RETURN v_updated;
END;
$function$;

DROP FUNCTION IF EXISTS public.reset_channel_status(p_username text, p_site text, p_status text);
CREATE OR REPLACE FUNCTION public.reset_channel_status(p_username text, p_site text, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.channel_assignments
     SET status         = p_status,
         last_heartbeat = now(),
         updated_at     = now()
   WHERE username = p_username AND site = p_site;
END;
$function$;

DROP FUNCTION IF EXISTS public.resolve_username(p_username text);
CREATE OR REPLACE FUNCTION public.resolve_username(p_username text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_email text;
BEGIN
  -- 1. Check user_profiles table (primary username store)
  SELECT up.email INTO v_email
  FROM public.user_profiles up
  WHERE LOWER(up.username) = LOWER(p_username)
  LIMIT 1;

  IF v_email IS NOT NULL THEN
    RETURN v_email;
  END IF;

  -- 2. Fallback: check auth.users raw_user_meta_data
  SELECT au.email INTO v_email
  FROM auth.users au
  WHERE LOWER(au.raw_user_meta_data->>'display_name') = LOWER(p_username)
     OR LOWER(au.raw_user_meta_data->>'username') = LOWER(p_username)
  LIMIT 1;

  RETURN v_email;
END;
$function$;

DROP FUNCTION IF EXISTS public.save_recording_with_links(p_rec jsonb, p_links jsonb, p_preview jsonb);
CREATE OR REPLACE FUNCTION public.save_recording_with_links(p_rec jsonb, p_links jsonb, p_preview jsonb)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_id         uuid;
  v_filename   text;
  v_thumb      text;
  v_sprite     text;
  v_preview    text;
  v_embed_url  text;
BEGIN
  v_filename  := p_rec->>'filename';
  v_thumb     := p_rec->>'thumbnail_url';
  v_sprite    := p_rec->>'sprite_url';
  v_preview   := p_rec->>'preview_url';
  v_embed_url := p_rec->>'embed_url';

  INSERT INTO public.recordings (
    username, filename, timestamp, room_title, tags, viewers,
    resolution, framerate, filesize, duration, gender, end_reason,
    embed_url, thumbnail_url, sprite_url, preview_url,
    instance_id
  ) VALUES (
    p_rec->>'username',
    v_filename,
    (p_rec->>'timestamp')::timestamptz,
    p_rec->>'room_title',
    ARRAY(
      SELECT jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p_rec->'tags') = 'array'
             THEN p_rec->'tags'
             ELSE '[]'::jsonb END
      )
    ),
    (p_rec->>'viewers')::int,
    p_rec->>'resolution',
    (p_rec->>'framerate')::int,
    (p_rec->>'filesize')::bigint,
    (p_rec->>'duration')::double precision,
    p_rec->>'gender',
    p_rec->>'end_reason',
    v_embed_url,
    v_thumb,
    v_sprite,
    v_preview,
    COALESCE(NULLIF(p_rec->>'instance_id', ''), 'default')
  )
  ON CONFLICT (filename) DO UPDATE SET
    username      = EXCLUDED.username,
    timestamp     = EXCLUDED.timestamp,
    room_title    = EXCLUDED.room_title,
    tags          = EXCLUDED.tags,
    viewers       = EXCLUDED.viewers,
    resolution    = EXCLUDED.resolution,
    framerate     = EXCLUDED.framerate,
    filesize      = EXCLUDED.filesize,
    duration      = EXCLUDED.duration,
    gender        = EXCLUDED.gender,
    end_reason    = EXCLUDED.end_reason,
    embed_url     = EXCLUDED.embed_url,
    thumbnail_url = EXCLUDED.thumbnail_url,
    sprite_url    = EXCLUDED.sprite_url,
    preview_url   = EXCLUDED.preview_url,
    instance_id   = EXCLUDED.instance_id,
    updated_at    = now()
  RETURNING id INTO v_id;

  IF p_links IS NOT NULL AND jsonb_array_length(p_links) > 0 THEN
    DELETE FROM public.upload_links WHERE recording_id = v_id;

    INSERT INTO public.upload_links (recording_id, host, url, instance_id)
    SELECT
      v_id,
      l->>'host',
      l->>'url',
      COALESCE(NULLIF(l->>'instance_id', ''), 'default')
    FROM jsonb_array_elements(p_links) l;
  END IF;

  IF p_preview IS NOT NULL AND jsonb_typeof(p_preview) = 'object' THEN
    INSERT INTO public.preview_images (
      filename, recording_id, thumbnail_url, sprite_url, preview_url,
      sprite_vtt_url, instance_id, uploaded_at
    ) VALUES (
      v_filename,
      v_id,
      p_preview->>'thumbnail_url',
      p_preview->>'sprite_url',
      p_preview->>'preview_url',
      p_preview->>'sprite_vtt_url',
      COALESCE(NULLIF(p_preview->>'instance_id', ''), 'default'),
      COALESCE((p_preview->>'uploaded_at')::timestamptz, now())
    )
    ON CONFLICT (filename) DO UPDATE SET
      recording_id   = EXCLUDED.recording_id,
      thumbnail_url  = COALESCE(EXCLUDED.thumbnail_url, preview_images.thumbnail_url),
      sprite_url     = COALESCE(EXCLUDED.sprite_url, preview_images.sprite_url),
      preview_url    = COALESCE(EXCLUDED.preview_url, preview_images.preview_url),
      sprite_vtt_url = COALESCE(EXCLUDED.sprite_vtt_url, preview_images.sprite_vtt_url),
      instance_id    = EXCLUDED.instance_id,
      uploaded_at    = EXCLUDED.uploaded_at;
  END IF;

  RETURN v_id::text;
END;
$function$;

DROP FUNCTION IF EXISTS public.touch_channel_recordings(p_node_id text, p_channels jsonb);
CREATE OR REPLACE FUNCTION public.touch_channel_recordings(p_node_id text, p_channels jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_pair  jsonb;
    v_rows  int;
    v_touched int := 0;
BEGIN
    IF p_node_id IS NULL OR p_node_id = '' OR p_channels IS NULL THEN
        RETURN 0;
    END IF;

    FOR v_pair IN SELECT * FROM jsonb_array_elements(p_channels)
    LOOP
        UPDATE channel_assignments ca
           SET last_recorded_at = now(),
               updated_at       = now()
         WHERE ca.username      = v_pair->>'username'
           AND ca.site          = COALESCE(NULLIF(v_pair->>'site', ''), 'chaturbate')
           AND ca.assigned_node = p_node_id
           AND ca.status        = 'claimed';
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_touched := v_touched + v_rows;
    END LOOP;

    RETURN v_touched;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_user_channels_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_collection_items_set_position()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_max integer;
BEGIN
  IF NEW.position IS NULL OR NEW.position = 0 THEN
    SELECT COALESCE(MAX(position), -1) INTO v_max
    FROM public.user_collection_items
    WHERE collection_id = NEW.collection_id;
    NEW.position := v_max + 1;
  END IF;
  RETURN NEW;
END;
$function$;

-- Coordination & Maintenance Triggers
DROP TRIGGER IF EXISTS update_app_settings_updated_at ON public.app_settings;
CREATE TRIGGER update_app_settings_updated_at BEFORE UPDATE ON public.app_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_enforce_fair_share_claim ON public.channel_assignments;
CREATE TRIGGER trg_enforce_fair_share_claim BEFORE UPDATE ON public.channel_assignments FOR EACH ROW EXECUTE FUNCTION enforce_fair_share_claim();

DROP TRIGGER IF EXISTS trg_protect_live_owner_assignment ON public.channel_assignments;
CREATE TRIGGER trg_protect_live_owner_assignment BEFORE UPDATE ON public.channel_assignments FOR EACH ROW EXECUTE FUNCTION protect_live_owner_assignment();

DROP TRIGGER IF EXISTS trg_protect_recording_assignment ON public.channel_assignments;
CREATE TRIGGER trg_protect_recording_assignment BEFORE UPDATE ON public.channel_assignments FOR EACH ROW EXECUTE FUNCTION protect_recording_assignment();

DROP TRIGGER IF EXISTS update_channel_assignments_updated_at ON public.channel_assignments;
CREATE TRIGGER update_channel_assignments_updated_at BEFORE UPDATE ON public.channel_assignments FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_channels_updated_at ON public.channels;
CREATE TRIGGER update_channels_updated_at BEFORE UPDATE ON public.channels FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_nodes_updated_at ON public.nodes;
CREATE TRIGGER update_nodes_updated_at BEFORE UPDATE ON public.nodes FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_recordings_updated_at ON public.recordings;
CREATE TRIGGER update_recordings_updated_at BEFORE UPDATE ON public.recordings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trigger_notify_requesters_on_upload ON public.upload_links;
CREATE TRIGGER trigger_notify_requesters_on_upload AFTER INSERT ON public.upload_links FOR EACH ROW EXECUTE FUNCTION notify_requesters_on_upload();

DROP TRIGGER IF EXISTS trg_collection_item_position ON public.user_collection_items;
CREATE TRIGGER trg_collection_item_position BEFORE INSERT ON public.user_collection_items FOR EACH ROW EXECUTE FUNCTION user_collection_items_set_position();

-- ── 7. Row Level Security (RLS) ───────────────────────────────────────────────

-- Enable RLS across all tables
ALTER TABLE public._schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_creatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comment_likes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.controller_lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.disk_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edge_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.performer_follows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pipeline_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pool_autopilot ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.premium_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.preview_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recordings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saved_videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.site_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tunnels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upload_host_backoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upload_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upload_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_collection_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_premium ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_later_items ENABLE ROW LEVEL SECURITY;

-- Policies
DROP POLICY IF EXISTS "service_role_only" ON public._schema_migrations;
CREATE POLICY "service_role_only" ON public._schema_migrations FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_only" ON public.activity_events;
CREATE POLICY "service_role_only" ON public.activity_events FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "ad_creatives_public_read" ON public.ad_creatives;
CREATE POLICY "ad_creatives_public_read" ON public.ad_creatives FOR SELECT TO public USING (true) ;

DROP POLICY IF EXISTS "ad_settings_public_read" ON public.ad_settings;
CREATE POLICY "ad_settings_public_read" ON public.ad_settings FOR SELECT TO public USING (true) ;

DROP POLICY IF EXISTS "app_settings_anon_cookie_update" ON public.app_settings;
CREATE POLICY "app_settings_anon_cookie_update" ON public.app_settings FOR UPDATE TO anon USING (((key)::text ~~ 'dvr_settings:%'::text)) WITH CHECK (((key)::text ~~ 'dvr_settings:%'::text));

DROP POLICY IF EXISTS "app_settings_anon_cookie_write" ON public.app_settings;
CREATE POLICY "app_settings_anon_cookie_write" ON public.app_settings FOR INSERT TO anon  WITH CHECK (((key)::text ~~ 'dvr_settings:%'::text));

DROP POLICY IF EXISTS "app_settings_public_select" ON public.app_settings;
CREATE POLICY "app_settings_public_select" ON public.app_settings FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "app_settings_service_all" ON public.app_settings;
CREATE POLICY "app_settings_service_all" ON public.app_settings FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "channel_assignments_public_select" ON public.channel_assignments;
CREATE POLICY "channel_assignments_public_select" ON public.channel_assignments FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "channel_assignments_service_all" ON public.channel_assignments;
CREATE POLICY "channel_assignments_service_all" ON public.channel_assignments FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "channel_logs_public_select" ON public.channel_logs;
CREATE POLICY "channel_logs_public_select" ON public.channel_logs FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "channel_logs_service_all" ON public.channel_logs;
CREATE POLICY "channel_logs_service_all" ON public.channel_logs FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "channels_public_select" ON public.channels;
CREATE POLICY "channels_public_select" ON public.channels FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "channels_service_all" ON public.channels;
CREATE POLICY "channels_service_all" ON public.channels FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "comment_likes_public_select" ON public.comment_likes;
CREATE POLICY "comment_likes_public_select" ON public.comment_likes FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "comment_likes_service_all" ON public.comment_likes;
CREATE POLICY "comment_likes_service_all" ON public.comment_likes FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "comment_likes_session_delete" ON public.comment_likes;
CREATE POLICY "comment_likes_session_delete" ON public.comment_likes FOR DELETE TO authenticated USING (((session_id IS NOT NULL) AND (session_id <> ''::text))) ;

DROP POLICY IF EXISTS "comment_likes_session_insert" ON public.comment_likes;
CREATE POLICY "comment_likes_session_insert" ON public.comment_likes FOR INSERT TO authenticated  WITH CHECK (((session_id IS NOT NULL) AND (session_id <> ''::text)));

DROP POLICY IF EXISTS "comments_public_select" ON public.comments;
CREATE POLICY "comments_public_select" ON public.comments FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "comments_service_all" ON public.comments;
CREATE POLICY "comments_service_all" ON public.comments FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "comments_session_delete" ON public.comments;
CREATE POLICY "comments_session_delete" ON public.comments FOR DELETE TO authenticated USING (((session_id IS NOT NULL) AND (session_id <> ''::text))) ;

DROP POLICY IF EXISTS "comments_session_insert" ON public.comments;
CREATE POLICY "comments_session_insert" ON public.comments FOR INSERT TO authenticated  WITH CHECK (((session_id IS NOT NULL) AND (session_id <> ''::text)));

DROP POLICY IF EXISTS "comments_session_update" ON public.comments;
CREATE POLICY "comments_session_update" ON public.comments FOR UPDATE TO authenticated USING (((session_id IS NOT NULL) AND (session_id <> ''::text))) WITH CHECK (((session_id IS NOT NULL) AND (session_id <> ''::text)));

DROP POLICY IF EXISTS "service_role_only" ON public.controller_lease;
CREATE POLICY "service_role_only" ON public.controller_lease FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "disk_usage_public_select" ON public.disk_usage;
CREATE POLICY "disk_usage_public_select" ON public.disk_usage FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "disk_usage_service_all" ON public.disk_usage;
CREATE POLICY "disk_usage_service_all" ON public.disk_usage FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_only" ON public.edge_cache;
CREATE POLICY "service_role_only" ON public.edge_cache FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "nodes_public_select" ON public.nodes;
CREATE POLICY "nodes_public_select" ON public.nodes FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "nodes_service_all" ON public.nodes;
CREATE POLICY "nodes_service_all" ON public.nodes FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "performer_follows_public_select" ON public.performer_follows;

DROP POLICY IF EXISTS "performer_follows_service_all" ON public.performer_follows;
CREATE POLICY "performer_follows_service_all" ON public.performer_follows FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "user_owns_rows" ON public.performer_follows;
CREATE POLICY "user_owns_rows" ON public.performer_follows FOR ALL TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));

DROP POLICY IF EXISTS "pipeline_states_public_select" ON public.pipeline_states;
CREATE POLICY "pipeline_states_public_select" ON public.pipeline_states FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "pipeline_states_service_all" ON public.pipeline_states;
CREATE POLICY "pipeline_states_service_all" ON public.pipeline_states FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "pool_autopilot_public_select" ON public.pool_autopilot;
CREATE POLICY "pool_autopilot_public_select" ON public.pool_autopilot FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "pool_autopilot_service_all" ON public.pool_autopilot;
CREATE POLICY "pool_autopilot_service_all" ON public.pool_autopilot FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "user_owns_rows" ON public.premium_purchases;
CREATE POLICY "user_owns_rows" ON public.premium_purchases FOR ALL TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));

DROP POLICY IF EXISTS "preview_images_public_select" ON public.preview_images;
CREATE POLICY "preview_images_public_select" ON public.preview_images FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "preview_images_service_all" ON public.preview_images;
CREATE POLICY "preview_images_service_all" ON public.preview_images FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "reactions_public_select" ON public.reactions;
CREATE POLICY "reactions_public_select" ON public.reactions FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "reactions_service_all" ON public.reactions;
CREATE POLICY "reactions_service_all" ON public.reactions FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "reactions_session_delete" ON public.reactions;
CREATE POLICY "reactions_session_delete" ON public.reactions FOR DELETE TO authenticated USING (((session_id IS NOT NULL) AND (session_id <> ''::text))) ;

DROP POLICY IF EXISTS "reactions_session_insert" ON public.reactions;
CREATE POLICY "reactions_session_insert" ON public.reactions FOR INSERT TO authenticated  WITH CHECK (((session_id IS NOT NULL) AND (session_id <> ''::text)));

DROP POLICY IF EXISTS "reactions_session_update" ON public.reactions;
CREATE POLICY "reactions_session_update" ON public.reactions FOR UPDATE TO authenticated USING (((session_id IS NOT NULL) AND (session_id <> ''::text))) WITH CHECK (((session_id IS NOT NULL) AND (session_id <> ''::text)));

DROP POLICY IF EXISTS "public_read_recordings" ON public.recordings;

DROP POLICY IF EXISTS "recordings_public_select" ON public.recordings;
CREATE POLICY "recordings_public_select" ON public.recordings FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "recordings_service_all" ON public.recordings;
CREATE POLICY "recordings_service_all" ON public.recordings FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "requests_public_select" ON public.requests;

DROP POLICY IF EXISTS "requests_service_all" ON public.requests;
CREATE POLICY "requests_service_all" ON public.requests FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "user_owns_rows" ON public.requests;
CREATE POLICY "user_owns_rows" ON public.requests FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "user_owns_rows" ON public.saved_videos;
CREATE POLICY "user_owns_rows" ON public.saved_videos FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "site_settings_read" ON public.site_settings;
CREATE POLICY "site_settings_read" ON public.site_settings FOR SELECT TO public USING (true) ;

DROP POLICY IF EXISTS "tunnels_public_select" ON public.tunnels;
CREATE POLICY "tunnels_public_select" ON public.tunnels FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "tunnels_service_all" ON public.tunnels;
CREATE POLICY "tunnels_service_all" ON public.tunnels FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "upload_host_backoffs_public_select" ON public.upload_host_backoffs;
CREATE POLICY "upload_host_backoffs_public_select" ON public.upload_host_backoffs FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "upload_host_backoffs_service_all" ON public.upload_host_backoffs;
CREATE POLICY "upload_host_backoffs_service_all" ON public.upload_host_backoffs FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "upload_journal_public_select" ON public.upload_journal;
CREATE POLICY "upload_journal_public_select" ON public.upload_journal FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "upload_journal_service_all" ON public.upload_journal;
CREATE POLICY "upload_journal_service_all" ON public.upload_journal FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "public_read_upload_links" ON public.upload_links;

DROP POLICY IF EXISTS "upload_links_public_select" ON public.upload_links;
CREATE POLICY "upload_links_public_select" ON public.upload_links FOR SELECT TO anon, authenticated USING (true) ;

DROP POLICY IF EXISTS "upload_links_service_all" ON public.upload_links;
CREATE POLICY "upload_links_service_all" ON public.upload_links FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "user_collection_items_own_delete" ON public.user_collection_items;
CREATE POLICY "user_collection_items_own_delete" ON public.user_collection_items FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM user_collections c
  WHERE ((c.id = user_collection_items.collection_id) AND (c.user_id = (( SELECT auth.uid() AS uid))::text))))) ;

DROP POLICY IF EXISTS "user_collection_items_own_insert" ON public.user_collection_items;
CREATE POLICY "user_collection_items_own_insert" ON public.user_collection_items FOR INSERT TO authenticated  WITH CHECK ((EXISTS ( SELECT 1
   FROM user_collections c
  WHERE ((c.id = user_collection_items.collection_id) AND (c.user_id = (( SELECT auth.uid() AS uid))::text)))));

DROP POLICY IF EXISTS "user_collection_items_own_select" ON public.user_collection_items;
CREATE POLICY "user_collection_items_own_select" ON public.user_collection_items FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM user_collections c
  WHERE ((c.id = user_collection_items.collection_id) AND (c.user_id = (( SELECT auth.uid() AS uid))::text))))) ;

DROP POLICY IF EXISTS "user_collection_items_own_update" ON public.user_collection_items;
CREATE POLICY "user_collection_items_own_update" ON public.user_collection_items FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM user_collections c
  WHERE ((c.id = user_collection_items.collection_id) AND (c.user_id = (( SELECT auth.uid() AS uid))::text))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM user_collections c
  WHERE ((c.id = user_collection_items.collection_id) AND (c.user_id = (( SELECT auth.uid() AS uid))::text)))));

DROP POLICY IF EXISTS "user_collection_items_service_all" ON public.user_collection_items;
CREATE POLICY "user_collection_items_service_all" ON public.user_collection_items FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "user_owns_rows" ON public.user_collections;
CREATE POLICY "user_owns_rows" ON public.user_collections FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "user_owns_rows" ON public.user_notification_preferences;
CREATE POLICY "user_owns_rows" ON public.user_notification_preferences FOR ALL TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));

DROP POLICY IF EXISTS "user_owns_rows" ON public.user_notifications;
CREATE POLICY "user_owns_rows" ON public.user_notifications FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "user_owns_rows" ON public.user_premium;
CREATE POLICY "user_owns_rows" ON public.user_premium FOR ALL TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));

DROP POLICY IF EXISTS "user_owns_rows" ON public.user_profiles;
CREATE POLICY "user_owns_rows" ON public.user_profiles FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "user_owns_rows" ON public.user_roles;
CREATE POLICY "user_owns_rows" ON public.user_roles FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "user_owns_rows" ON public.watch_history;
CREATE POLICY "user_owns_rows" ON public.watch_history FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

DROP POLICY IF EXISTS "user_owns_rows" ON public.watch_later_items;
CREATE POLICY "user_owns_rows" ON public.watch_later_items FOR ALL TO authenticated USING ((user_id = (( SELECT auth.uid() AS uid))::text)) WITH CHECK ((user_id = (( SELECT auth.uid() AS uid))::text));

-- ── 8. API Role Grants & Security Hardening ──────────────────────────────────

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role;

GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon, authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;

-- Keep function execute opt-in: functions are private to service_role by default
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

-- Grant execution only on client-intended public API functions
GRANT EXECUTE ON FUNCTION public.reorder_collection_items(text, text[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_site_stats() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_tag_counts() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_performer_stats() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_reaction_counts(text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_comment_feed(text, text, integer, integer, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_comment_like_stats(integer, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_comment_like_stats(integer[], text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_user_history_stats(text) TO authenticated, service_role;

-- Restricted security-sensitive RPC revokes
-- 1. Fleet & Node coordination functions
REVOKE ALL ON FUNCTION public.claim_channels(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_channels(text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.claim_controller_lease(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_controller_lease(text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.claim_live_channels(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_live_channels(text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.claim_offline_channels(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_offline_channels(text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.claim_specific_channel(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_specific_channel(text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.fair_share_target(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fair_share_target(text) TO service_role;

REVOKE ALL ON FUNCTION public.mark_channel_recording(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_channel_recording(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.reassign_channel(text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reassign_channel(text, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.reclaim_node_channels(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reclaim_node_channels(text) TO service_role;

REVOKE ALL ON FUNCTION public.release_controller_lease(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_controller_lease(text) TO service_role;

REVOKE ALL ON FUNCTION public.reset_channel_status(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_channel_status(text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.save_recording_with_links(jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_recording_with_links(jsonb, jsonb, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.touch_channel_recordings(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.touch_channel_recordings(text, jsonb) TO service_role;

-- 2. Backend admin, uploader & server-authoritative functions
REVOKE ALL ON FUNCTION public.get_admin_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_stats() TO service_role;

REVOKE ALL ON FUNCTION public.recordings_without_upload_links() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recordings_without_upload_links() TO service_role;

REVOKE ALL ON FUNCTION public.increment_viewer_count(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_viewer_count(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.resolve_username(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_username(text) TO service_role;

REVOKE ALL ON FUNCTION public.claim_premium_reward(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_premium_reward(uuid, integer, integer) TO service_role;

-- 3. Trigger functions (never callable via RPC)
REVOKE ALL ON FUNCTION public.user_collection_items_set_position() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.notify_requesters_on_upload() FROM PUBLIC, anon, authenticated;

-- 4. Auth hook (GoTrue only)
REVOKE ALL ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin, service_role;

-- ── 9. Storage Performance Tuning ────────────────────────────────────────────

ALTER TABLE public.nodes SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.controller_lease SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.channel_assignments SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE public.app_settings SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE public.edge_cache SET (fillfactor = 90, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);

-- ── 10. Channel profile columns (profile scraper) ────────────────────────────
-- The Go backend's ChannelProfile struct (database/supabase.go) PATCHes these
-- columns when a performer profile is scraped. Older snapshots of this schema
-- predate them; keep in sync with the struct's json tags.

ALTER TABLE public.channels
  ADD COLUMN IF NOT EXISTS follower_count integer,
  ADD COLUMN IF NOT EXISTS location text,
  ADD COLUMN IF NOT EXISTS real_name text,
  ADD COLUMN IF NOT EXISTS body_decorations text,
  ADD COLUMN IF NOT EXISTS smoke_drink text,
  ADD COLUMN IF NOT EXISTS body_type text,
  ADD COLUMN IF NOT EXISTS display_birthday text,
  ADD COLUMN IF NOT EXISTS display_age integer,
  ADD COLUMN IF NOT EXISTS about_me text,
  ADD COLUMN IF NOT EXISTS wish_list text,
  ADD COLUMN IF NOT EXISTS fan_club_cost integer,
  ADD COLUMN IF NOT EXISTS sex text,
  ADD COLUMN IF NOT EXISTS subgender text,
  ADD COLUMN IF NOT EXISTS interested_in jsonb,
  ADD COLUMN IF NOT EXISTS photo_sets jsonb,
  ADD COLUMN IF NOT EXISTS social_medias jsonb,
  ADD COLUMN IF NOT EXISTS last_broadcast text,
  ADD COLUMN IF NOT EXISTS room_status text,
  ADD COLUMN IF NOT EXISTS avatar_url text,
  ADD COLUMN IF NOT EXISTS profile_scraped_at timestamptz;

-- Refresh PostgREST schema cache
NOTIFY pgrst, 'reload schema';
