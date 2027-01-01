-- 045-moment-embeddings.sql
-- Optional Phase 3 storage for multimodal clip embeddings produced by
-- backend/ml/embed_worker.py (CLIP/CLAP/YAMNet ONNX or ffmpeg descriptors).
-- Service-role only; not read by public routes.
-- Safe to run multiple times (idempotent). Requires 044.

CREATE TABLE IF NOT EXISTS public.moment_embeddings (
  id bigserial PRIMARY KEY,
  clip_id uuid NOT NULL REFERENCES public.clips(id) ON DELETE CASCADE,
  recording_id uuid REFERENCES public.recordings(id) ON DELETE SET NULL,
  performer_key text NOT NULL DEFAULT '',
  modality text NOT NULL DEFAULT 'multimodal'
    CHECK (modality IN ('video', 'audio', 'multimodal')),
  model_version text NOT NULL DEFAULT 'descriptor-v1',
  dim integer NOT NULL DEFAULT 0 CHECK (dim >= 0),
  embedding jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clip_id, model_version, modality)
);

CREATE INDEX IF NOT EXISTS idx_moment_embeddings_clip
  ON public.moment_embeddings (clip_id);
CREATE INDEX IF NOT EXISTS idx_moment_embeddings_performer
  ON public.moment_embeddings (performer_key, created_at DESC);

REVOKE ALL ON TABLE public.moment_embeddings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.moment_embeddings_id_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.moment_embeddings TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.moment_embeddings_id_seq TO service_role;

ALTER TABLE public.moment_embeddings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "moment_embeddings_service_all" ON public.moment_embeddings;
CREATE POLICY "moment_embeddings_service_all"
  ON public.moment_embeddings
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

NOTIFY pgrst, 'reload schema';
