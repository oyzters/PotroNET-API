import type { VercelRequest } from '@vercel/node';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from './supabase';

export interface AuthUser {
    id: string;
    email: string;
    role: string;
}

interface Session { user: AuthUser | null; banned: boolean }

let authClient: SupabaseClient | null = null;
const sessions = new WeakMap<object, Promise<Session>>();

/** Quién manda la petición, separando «sin sesión» de «cuenta suspendida». Casi siempre se quiere getAuthUser. */
export function getSession(req: VercelRequest): Promise<Session> {
    // El enrutador y la ruta la piden por separado: se resuelve una vez por petición
    let session = sessions.get(req.headers);
    if (!session) {
        session = readSession(req.headers.authorization);
        sessions.set(req.headers, session);
    }
    return session;
}

async function readSession(authorization?: string): Promise<Session> {
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (!token) return { user: null, banned: false };

    authClient ??= createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: { user }, error } = await authClient.auth.getUser(token);
    if (error || !user) return { user: null, banned: error?.code === 'user_banned' };

    const { data: profile } = await supabaseAdmin
        .from('profiles').select('role, is_banned').eq('id', user.id).single();
    if (profile?.is_banned) return { user: null, banned: true };

    return { user: { id: user.id, email: user.email!, role: profile?.role || 'user' }, banned: false };
}

/** Null sin sesión o con la cuenta suspendida, aunque su token siga vigente. */
export async function getAuthUser(req: VercelRequest): Promise<AuthUser | null> {
    return (await getSession(req)).user;
}

export function requireAdmin(user: AuthUser | null): boolean {
    return user !== null && (user.role === 'admin' || user.role === 'sudo');
}

export function requireSudo(user: AuthUser | null): boolean {
    return user !== null && user.role === 'sudo';
}
