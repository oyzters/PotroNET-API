import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { background } from '../lib/background';
import { firstMessageOfDayTemplate, firstMessageTemplate } from '../lib/email-templates';
import { getFriendIds } from '../lib/friends';
import { mediaIn, previewMessage } from '../lib/messages';
import { getName, sendOptionalEmail } from '../lib/notify';
import { sendPush } from '../lib/push';
import { buildPublicUrl, isRealMedia } from '../lib/r2';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const MAX_LENGTH = 1000;
const PAGE = 40;
const MEDIA_KEY = /^messages\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+$/;
const FIELDS = 'id, sender_id, receiver_id, content, is_read, created_at, reply:reply_to(id, sender_id, content)';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const present = ({ reply, ...message }: any) => ({
    ...message,
    media: mediaIn(message.content),
    reply: reply && { id: reply.id, sender_id: reply.sender_id, preview: previewMessage(reply.content) },
});

const pair = (a: string, b: string) => `and(sender_id.eq.${a},receiver_id.eq.${b}),and(sender_id.eq.${b},receiver_id.eq.${a})`;

async function hasWritten(from: string, to: string): Promise<boolean> {
    const { data } = await supabaseAdmin.from('messages').select('id').eq('sender_id', from).eq('receiver_id', to).limit(1);
    return !!data?.length;
}

/** null si se le puede escribir; si no, el motivo. */
async function blockedReason(userId: string, partner: { id: string; full_name: string; is_banned: boolean }): Promise<string | null> {
    if (partner.is_banned) return 'Esta cuenta está suspendida.';
    const [settings, iFollow, followsMe, wroteMe] = await Promise.all([
        supabaseAdmin.from('user_settings').select('dm_privacy').eq('user_id', partner.id).maybeSingle(),
        supabaseAdmin.from('follows').select('id').eq('follower_id', userId).eq('following_id', partner.id).maybeSingle(),
        supabaseAdmin.from('follows').select('id').eq('follower_id', partner.id).eq('following_id', userId).maybeSingle(),
        hasWritten(partner.id, userId),
    ]);
    // Si esa persona ya te escribió, siempre puedes contestar
    if (wroteMe) return null;
    if (settings.data?.dm_privacy === 'friends' && !(iFollow.data && followsMe.data)) return `${partner.full_name} solo recibe mensajes de sus amigos.`;
    if (settings.data?.dm_privacy === 'followers' && !iFollow.data) return `${partner.full_name} solo recibe mensajes de quien le sigue.`;
    return null;
}

// GET|POST /messages
export async function messagesIndex(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (req.method === 'GET') return listConversations(res, user.id);
    if (req.method === 'POST') return sendMessage(req, res, user.id);
    return res.status(405).json({ error: 'Method not allowed' });
}

async function listConversations(res: VercelResponse, userId: string) {
    const [{ data: rows, error }, friendIds] = await Promise.all([
        supabaseAdmin.rpc('get_conversations', { p_user: userId }),
        getFriendIds(userId),
    ]);
    if (error) throw error;
    if (rows.length === 0) return res.status(200).json({ conversations: [] });

    const { data: profiles, error: profilesError } = await supabaseAdmin
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .from('profiles').select('id, full_name, avatar_url').in('id', rows.map((r: any) => r.partner_id));
    if (profilesError) throw profilesError;

    const byId = new Map(profiles.map(p => [p.id, p]));
    const friends = new Set(friendIds);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conversations = (rows as any[])
        .filter(row => byId.has(row.partner_id))
        .map(row => ({
            user: byId.get(row.partner_id),
            last: { preview: previewMessage(row.content), sender_id: row.sender_id, created_at: row.created_at, is_read: row.is_read },
            unread: row.unread,
            // Solicitud: me escribió alguien que no es mi amigo y no le he contestado
            is_request: !row.i_wrote && !friends.has(row.partner_id),
        }))
        .sort((a, b) => b.last.created_at.localeCompare(a.last.created_at));
    return res.status(200).json({ conversations });
}

async function sendMessage(req: VercelRequest, res: VercelResponse, userId: string) {
    const { receiver_id, content, media_key, reply_to } = req.body ?? {};
    if (!isValidUUID(receiver_id)) return res.status(400).json({ error: 'Destinatario inválido' });
    if (receiver_id === userId) return res.status(400).json({ error: 'No puedes escribirte a ti' });

    let text: string;
    let media: string | null = null;
    if (media_key !== undefined) {
        if (typeof media_key !== 'string' || !MEDIA_KEY.test(media_key)) return res.status(400).json({ error: 'Archivo inválido' });
        media = media_key;
        text = buildPublicUrl(media_key);
    } else {
        text = typeof content === 'string' ? content.trim() : '';
        if (!text) return res.status(400).json({ error: 'Escribe un mensaje' });
    }
    if (text.length > MAX_LENGTH) return res.status(400).json({ error: `El mensaje no puede pasar de ${MAX_LENGTH} caracteres` });

    const { data: partner } = await supabaseAdmin.from('profiles').select('id, full_name, is_banned').eq('id', receiver_id).maybeSingle();
    if (!partner) return res.status(404).json({ error: 'Esa persona ya no está en PotroNET' });
    const reason = await blockedReason(userId, partner);
    if (reason) return res.status(403).json({ error: reason });

    if (reply_to !== undefined && reply_to !== null) {
        const { data: original } = isValidUUID(reply_to)
            ? await supabaseAdmin.from('messages').select('id').eq('id', reply_to).or(pair(userId, receiver_id)).maybeSingle()
            : { data: null };
        if (!original) return res.status(400).json({ error: 'El mensaje al que respondes ya no existe' });
    }

    if (media && !await isRealMedia(media)) return res.status(400).json({ error: 'No pudimos leer el archivo. Vuelve a subirlo.' });

    const { data, error } = await supabaseAdmin.from('messages')
        .insert({ sender_id: userId, receiver_id, content: text, reply_to: reply_to ?? null })
        .select(FIELDS).single();
    if (error) throw error;

    background(announce(userId, receiver_id, previewMessage(text)));
    return res.status(201).json({ message: present(data) });
}

/** Celular siempre; correo solo con el primer mensaje de la historia y el primero de cada día. */
async function announce(senderId: string, receiverId: string, text: string) {
    const name = await getName(senderId);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const sent = () => supabaseAdmin.from('messages').select('id', { count: 'exact', head: true }).eq('sender_id', senderId).eq('receiver_id', receiverId);
    const [, total, sentToday] = await Promise.all([
        sendPush(receiverId, 'message', { title: name, body: text, url: `/messages/${senderId}`, tag: `msg-${senderId}` }),
        sent(),
        sent().gte('created_at', today.toISOString()),
    ]);
    if (total.count === 1) await sendOptionalEmail(receiverId, `${name} te escribió en PotroNET`, firstMessageTemplate(name, text));
    else if (sentToday.count === 1) await sendOptionalEmail(receiverId, `${name} te escribió hoy en PotroNET`, firstMessageOfDayTemplate(name, text));
}

// GET|PATCH|DELETE /messages/:userId
export async function messagesByUser(req: VercelRequest, res: VercelResponse, partnerId: string) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!isValidUUID(partnerId)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method === 'GET') return getConversation(req, res, user.id, partnerId);
    if (req.method === 'PATCH') {
        await markRead(user.id, partnerId);
        return res.status(200).json({ ok: true });
    }
    if (req.method === 'DELETE') return deleteRequest(res, user.id, partnerId);
    return res.status(405).json({ error: 'Method not allowed' });
}

async function markRead(userId: string, partnerId: string) {
    const { error } = await supabaseAdmin.from('messages').update({ is_read: true })
        .eq('sender_id', partnerId).eq('receiver_id', userId).eq('is_read', false);
    if (error) throw error;
}

/** Los más recientes; con `before` (fecha de un mensaje) los anteriores a ese. */
async function getConversation(req: VercelRequest, res: VercelResponse, userId: string, partnerId: string) {
    const before = typeof req.query.before === 'string' ? req.query.before : null;
    if (before && Number.isNaN(Date.parse(before))) return res.status(400).json({ error: 'Fecha inválida' });

    const { data: partner } = await supabaseAdmin.from('profiles').select('id, full_name, avatar_url, is_banned').eq('id', partnerId).maybeSingle();
    if (!partner) return res.status(404).json({ error: 'Esa persona ya no está en PotroNET' });

    let query = supabaseAdmin.from('messages').select(FIELDS).or(pair(userId, partnerId))
        .order('created_at', { ascending: false }).limit(PAGE + 1);
    if (before) query = query.lt('created_at', before);

    const [{ data, error }, friendIds, iWrote, reason] = await Promise.all([
        query, getFriendIds(userId), hasWritten(userId, partnerId), blockedReason(userId, partner),
    ]);
    if (error) throw error;
    if (!before) await markRead(userId, partnerId);

    return res.status(200).json({
        user: { id: partner.id, full_name: partner.full_name, avatar_url: partner.avatar_url },
        messages: data.slice(0, PAGE).reverse().map(present),
        has_more: data.length > PAGE,
        is_request: data.length > 0 && !iWrote && !friendIds.includes(partnerId),
        blocked_reason: reason,
    });
}

/** Solo se borran solicitudes: una conversación contestada también es de la otra persona. */
async function deleteRequest(res: VercelResponse, userId: string, partnerId: string) {
    if (await hasWritten(userId, partnerId)) return res.status(409).json({ error: 'Ya contestaste esta conversación, no se puede eliminar' });
    const { error } = await supabaseAdmin.from('messages').delete().eq('sender_id', partnerId).eq('receiver_id', userId);
    if (error) throw error;
    return res.status(200).json({ ok: true });
}
