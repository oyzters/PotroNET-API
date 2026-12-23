-- ============================================================
-- 022: Solo cuentas con correo institucional
--
-- El registro de la API ya pide @potros.itson.edu.mx, pero al entrar con
-- Google (o al llamar a Auth con la llave pública) se creaba la cuenta con
-- cualquier correo. La regla queda en el alta, por donde pasan todas.
-- No afecta a las cuentas que ya existen.
-- ============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF lower(coalesce(NEW.email, '')) NOT LIKE '%@potros.itson.edu.mx' THEN
    RAISE EXCEPTION 'Solo se permiten correos @potros.itson.edu.mx';
  END IF;

  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, COALESCE(NEW.raw_user_meta_data->>'full_name', ''));
  RETURN NEW;
END;
$$;
