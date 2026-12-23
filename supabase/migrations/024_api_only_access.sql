-- ============================================================
-- 024: El navegador ya no toca las tablas
--
-- Se corre DESPUÉS de desplegar la API que acompaña esta migración:
-- la anterior todavía escribe con la sesión de cada persona.
--
-- Todo pasa por la API, que valida, modera y aplica límites y privacidad.
-- La app solo usa la base directo para escuchar en vivo.
-- ============================================================

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- En vivo: cada quien recibe solo sus mensajes y avisos (RLS filtra las filas)
GRANT SELECT ON public.messages, public.notifications TO authenticated;

-- Lo que se cree después también nace cerrado
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;
