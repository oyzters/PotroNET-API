-- ============================================================
-- 020: Historias (24 h) con texto, menciones, vistas y reacciones
--
-- Idempotente: se puede correr aunque alguna de estas tablas ya exista.
-- Todo el acceso pasa por la API con service role; por eso RLS queda
-- activo SIN políticas y sin permisos para anon/authenticated. La regla
-- de quién ve qué (solo amigos = seguimiento mutuo) vive en la API.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.stories (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    media_url     TEXT NOT NULL,
    media_key     TEXT NOT NULL DEFAULT '',
    media_type    TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
    text_overlays JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours'
);
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS media_key TEXT NOT NULL DEFAULT '';
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS text_overlays JSONB DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_stories_user_expires ON public.stories(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_stories_expires ON public.stories(expires_at);

CREATE TABLE IF NOT EXISTS public.story_views (
    story_id   UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    viewer_id  UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (story_id, viewer_id)
);
ALTER TABLE public.story_views ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS idx_story_views_unique ON public.story_views(story_id, viewer_id);
CREATE INDEX IF NOT EXISTS idx_story_views_viewer ON public.story_views(viewer_id);

CREATE TABLE IF NOT EXISTS public.story_mentions (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    story_id          UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    mentioned_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (story_id, mentioned_user_id)
);
CREATE INDEX IF NOT EXISTS idx_story_mentions_user ON public.story_mentions(mentioned_user_id);

CREATE TABLE IF NOT EXISTS public.story_reactions (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    story_id   UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (story_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_story_reactions_user ON public.story_reactions(user_id);

DO $$
DECLARE
    t TEXT;
    p RECORD;
BEGIN
    FOREACH t IN ARRAY ARRAY['stories', 'story_views', 'story_mentions', 'story_reactions'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
        EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
        FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
            EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, t);
        END LOOP;
    END LOOP;
END $$;
