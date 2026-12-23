import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const PAGE = 30;

// GET /unread: contadores para la navegación
export async function unreadCounts(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const [messages, notifications] = await Promise.all([
        supabaseAdmin.from('messages').select('id', { count: 'exact', head: true }).eq('receiver_id', user.id).eq('is_read', false),
        supabaseAdmin.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('is_read', false),
    ]);
    if (messages.error || notifications.error) throw messages.error ?? notifications.error;
    return res.status(200).json({ messages: messages.count || 0, notifications: notifications.count || 0 });
}

// GET|PATCH /notifications
export async function notificationsIndex(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (req.method === 'GET') return list(req, res, user.id);
    if (req.method === 'PATCH') return markRead(req, res, user.id);
    return res.status(405).json({ error: 'Method not allowed' });
}

/** Las más recientes; con `before` (fecha de un aviso) las anteriores a ese. */
async function list(req: VercelRequest, res: VercelResponse, userId: string) {
    const before = typeof req.query.before === 'string' ? req.query.before : null;
    if (before && Number.isNaN(Date.parse(before))) return res.status(400).json({ error: 'Fecha inválida' });

    let query = supabaseAdmin.from('notifications')
        .select('id, type, title, body, reference_id, is_read, created_at, actor:profiles!notifications_actor_id_fkey(id, full_name, avatar_url)')
        .eq('user_id', userId).order('created_at', { ascending: false }).limit(PAGE + 1);
    if (before) query = query.lt('created_at', before);
    const { data, error } = await query;
    if (error) throw error;

    // Para saber a quién ofrecerle «seguir también»
    const followers = data.flatMap(n => n.type === 'follow' && n.actor ? [(n.actor as unknown as { id: string }).id] : []);
    const { data: following } = followers.length
        ? await supabaseAdmin.from('follows').select('following_id').eq('follower_id', userId).in('following_id', followers)
        : { data: [] };
    const followed = new Set(following?.map(f => f.following_id));

    return res.status(200).json({
        notifications: data.slice(0, PAGE).map(n => ({ ...n, following: !!n.actor && followed.has((n.actor as unknown as { id: string }).id) })),
        has_more: data.length > PAGE,
    });
}

async function markRead(req: VercelRequest, res: VercelResponse, userId: string) {
    const { notification_id, mark_all_read } = req.body ?? {};
    if (!mark_all_read && !isValidUUID(notification_id)) return res.status(400).json({ error: 'ID inválido' });
    let query = supabaseAdmin.from('notifications').update({ is_read: true }).eq('user_id', userId).eq('is_read', false);
    if (!mark_all_read) query = query.eq('id', notification_id);
    const { error } = await query;
    if (error) throw error;
    return res.status(200).json({ ok: true });
}
