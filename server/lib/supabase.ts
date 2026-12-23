import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Se crea al primer uso: así la API arranca aunque falte una variable
let client: SupabaseClient | null = null;

export function getSupabaseAdmin(): SupabaseClient {
    client ??= createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
        auth: { persistSession: false, autoRefreshToken: false },
    });
    return client;
}

/**
 * Acceso completo a la base. RLS no aplica aquí: cada ruta comprueba quién pide y de quién es la fila.
 * El navegador no toca tablas; solo escucha en vivo sus mensajes y avisos.
 */
export const supabaseAdmin = new Proxy({} as SupabaseClient, {
    get(_target, prop) {
        return (getSupabaseAdmin() as unknown as Record<string | symbol, unknown>)[prop];
    },
});
