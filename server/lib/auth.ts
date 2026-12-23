import type { VercelRequest } from '@vercel/node';
import { createSupabaseClient, supabaseAdmin } from './supabase';

export interface AuthUser {
    id: string;
    email: string;
    role: string;
}

/** Quién manda la petición, separando «sin sesión» de «cuenta suspendida». Casi siempre se quiere getAuthUser. */
export async function getSession(req: VercelRequest): Promise<{ user: AuthUser | null; banned: boolean }> {
    const authHeader = req.headers.authorization;
    if (!authHeader) return { user: null, banned: false };

    const { data: { user }, error } = await createSupabaseClient(authHeader).auth.getUser();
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

export function requireAuth(user: AuthUser | null): user is AuthUser {
    return user !== null;
}

export function requireAdmin(user: AuthUser | null): boolean {
    return user !== null && (user.role === 'admin' || user.role === 'sudo');
}

export function requireSudo(user: AuthUser | null): boolean {
    return user !== null && user.role === 'sudo';
}
