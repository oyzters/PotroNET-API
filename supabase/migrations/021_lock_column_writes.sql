-- ============================================================
-- 021: Cerrar escrituras directas a columnas sensibles
--
-- Las políticas RLS deciden sobre QUÉ FILAS puede escribir una persona,
-- pero no sobre qué columnas. Con la llave pública cualquiera podía
-- cambiar en su propia fila role, is_banned, reputation o contadores, y
-- quien recibía un mensaje podía reescribir su texto.
--
-- Aquí se limita la escritura a las columnas que la app sí edita con la
-- sesión del usuario. Los triggers y la API con service role no cambian.
-- Se puede correr en cualquier momento: es compatible con la API anterior.
-- ============================================================

-- Perfiles: el alta la hace el trigger de auth, el borrado va en cascada.
REVOKE INSERT, UPDATE, DELETE ON public.profiles FROM anon, authenticated;
GRANT UPDATE (full_name, bio, avatar_url, cover_url, career_id, semester, interests, schedule_visibility)
    ON public.profiles TO authenticated;

-- Publicaciones: sin tocar contadores, autor ni fecha.
REVOKE INSERT, UPDATE ON public.publications FROM anon, authenticated;
GRANT INSERT (user_id, content, tags, media, image_url) ON public.publications TO authenticated;
GRANT UPDATE (content, tags, is_edited, updated_at) ON public.publications TO authenticated;

-- Mensajes: quien recibe solo puede marcar como leído.
REVOKE INSERT, UPDATE ON public.messages FROM anon, authenticated;
GRANT INSERT (sender_id, receiver_id, content, reply_to, is_message_request) ON public.messages TO authenticated;
GRANT UPDATE (is_read) ON public.messages TO authenticated;

-- Notificaciones y advertencias: solo marcar como vistas.
REVOKE INSERT, UPDATE ON public.notifications FROM anon, authenticated;
GRANT UPDATE (is_read) ON public.notifications TO authenticated;
REVOKE INSERT, UPDATE ON public.user_warnings FROM anon, authenticated;
GRANT UPDATE (is_acknowledged) ON public.user_warnings TO authenticated;
