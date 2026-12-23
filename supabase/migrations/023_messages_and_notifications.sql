-- ============================================================
-- 023: Mensajes y notificaciones
--
-- Compatible con la API anterior: se corre ANTES de desplegar la nueva.
-- ============================================================

-- Quién causó el aviso: para mostrar su foto, abrir su perfil o seguirle.
ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS actor_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (
  'friend_request', 'friend_accepted', 'follow',
  'message', 'message_request',
  'publication_reply', 'like', 'comment', 'mention',
  'tutoring', 'professor_review', 'achievement',
  'system', 'moderation', 'warning'
));

CREATE INDEX IF NOT EXISTS idx_notifications_user_date ON public.notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_actor ON public.notifications (actor_id);
-- Un aviso de «me gusta» por publicación: se actualiza en vez de repetirse
CREATE INDEX IF NOT EXISTS idx_notifications_reference ON public.notifications (user_id, type, reference_id);
CREATE INDEX IF NOT EXISTS idx_messages_unread ON public.messages (receiver_id, sender_id) WHERE NOT is_read;

-- Mensajes y avisos en vivo (RLS sigue decidiendo quién recibe cada fila)
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['messages', 'notifications'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;

-- Lista de conversaciones en una consulta: último mensaje, sin leer y si ya contesté
CREATE OR REPLACE FUNCTION public.get_conversations(p_user UUID)
RETURNS TABLE (
  partner_id UUID, content TEXT, sender_id UUID, created_at TIMESTAMPTZ,
  is_read BOOLEAN, unread BIGINT, i_wrote BOOLEAN
)
LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT DISTINCT ON (m.partner)
    m.partner, m.content, m.sender_id, m.created_at, m.is_read,
    count(*) FILTER (WHERE m.receiver_id = p_user AND NOT m.is_read) OVER (PARTITION BY m.partner),
    bool_or(m.sender_id = p_user) OVER (PARTITION BY m.partner)
  FROM (
    SELECT msg.*, CASE WHEN msg.sender_id = p_user THEN msg.receiver_id ELSE msg.sender_id END AS partner
    FROM public.messages msg
    WHERE msg.sender_id = p_user OR msg.receiver_id = p_user
  ) m
  ORDER BY m.partner, m.created_at DESC;
$$;
REVOKE EXECUTE ON FUNCTION public.get_conversations(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_conversations(UUID) TO service_role;

-- Al borrar una publicación o un comentario se van sus avisos: si no, llevan a una página
-- que ya no existe y dejan a la vista un texto que su autor eliminó.
CREATE INDEX IF NOT EXISTS idx_notifications_publication ON public.notifications (reference_id)
  WHERE type IN ('like', 'comment', 'publication_reply');

CREATE OR REPLACE FUNCTION public.remove_publication_notices()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.notifications
  WHERE reference_id = OLD.id::text AND type IN ('like', 'comment', 'publication_reply');
  RETURN OLD;
END $$;

CREATE OR REPLACE FUNCTION public.remove_comment_notice()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.notifications
  WHERE reference_id = OLD.publication_id::text AND type IN ('comment', 'publication_reply')
    AND actor_id = OLD.user_id AND body = left(OLD.content, 140);
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS publications_remove_notices ON public.publications;
CREATE TRIGGER publications_remove_notices AFTER DELETE ON public.publications
  FOR EACH ROW EXECUTE FUNCTION public.remove_publication_notices();

DROP TRIGGER IF EXISTS comments_remove_notice ON public.publication_comments;
CREATE TRIGGER comments_remove_notice AFTER DELETE ON public.publication_comments
  FOR EACH ROW EXECUTE FUNCTION public.remove_comment_notice();

-- Bitácora: borrar una cuenta, retirar una reseña y mandar un aviso también quedan registrados
ALTER TABLE public.moderation_actions DROP CONSTRAINT IF EXISTS moderation_actions_action_type_check;
ALTER TABLE public.moderation_actions ADD CONSTRAINT moderation_actions_action_type_check CHECK (action_type IN (
  'delete_publication', 'delete_comment', 'warn_user', 'ban_user', 'unban_user',
  'role_change', 'delete_user', 'resolve_report', 'dismiss_report', 'delete_review', 'send_notice'
));

-- La API ya escribía esta fecha pero la columna no existía: resolver un reporte fallaba
ALTER TABLE public.reports ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

-- También se puede reportar un comentario
ALTER TABLE public.reports DROP CONSTRAINT IF EXISTS reports_report_type_check;
ALTER TABLE public.reports ADD CONSTRAINT reports_report_type_check
  CHECK (report_type IN ('publication', 'comment', 'user', 'review'));

-- Ranking: solo estudiantes, sin cuentas del equipo
CREATE OR REPLACE VIEW public.user_rankings WITH (security_invoker = on) AS
SELECT p.id, p.full_name, p.avatar_url, p.reputation, p.friends_count, p.followers_count, p.following_count,
       p.semester, p.career_id, c.name AS career_name,
       p.reputation * 2 + p.friends_count * 3 + p.followers_count AS popularity_score
FROM public.profiles p
LEFT JOIN public.careers c ON c.id = p.career_id
WHERE NOT p.is_banned AND p.role = 'user';
