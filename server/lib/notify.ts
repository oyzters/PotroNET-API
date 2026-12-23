import { background } from './background';
import { sendEmail } from './email';
import { sendPush, type PushType } from './push';
import { supabaseAdmin } from './supabase';

export async function getName(userId: string): Promise<string> {
    const { data } = await supabaseAdmin.from('profiles').select('full_name').eq('id', userId).maybeSingle();
    return data?.full_name || 'Alguien';
}

interface Notice {
    userId: string;
    type: PushType;
    title: string;
    body?: string;
    /** Quien lo causó, si fue una persona. */
    actorId?: string;
    /** Id de lo que se abre: publicación, historia, sesión. */
    referenceId?: string;
    /** A dónde lleva el aviso del celular. */
    url: string;
}

/** Guarda el aviso y lo manda al celular. No hay que esperarlo para responder. */
export function notify(notice: Notice): void {
    background(deliver(notice));
}

async function deliver({ userId, type, title, body = '', actorId, referenceId, url }: Notice) {
    if (actorId === userId) return;
    const { error } = await supabaseAdmin.from('notifications').insert({
        user_id: userId, type, title, body, content: title, actor_id: actorId ?? null, reference_id: referenceId ?? '', is_read: false,
    });
    if (error) throw error;
    await sendPush(userId, type, { title, body, url, tag: referenceId ? `${type}-${referenceId}` : type });
}

/**
 * Deja un solo aviso de «me gusta» por publicación, con quién fue la última persona y cuántas van.
 * Si se quitan todos, el aviso desaparece.
 */
export function syncLikeNotice(publicationId: string, likedBy: string | null): void {
    background((async () => {
        const { data: publication } = await supabaseAdmin
            .from('publications').select('user_id, content').eq('id', publicationId).maybeSingle();
        if (!publication) return;

        const { data: likes, count, error } = await supabaseAdmin
            .from('publication_likes')
            .select('user_id, liker:profiles!publication_likes_user_id_fkey(full_name)', { count: 'exact' })
            .eq('publication_id', publicationId).neq('user_id', publication.user_id)
            .order('created_at', { ascending: false }).limit(1);
        if (error) throw error;

        const { data: existing } = await supabaseAdmin.from('notifications').select('id, is_read')
            .eq('user_id', publication.user_id).eq('type', 'like').eq('reference_id', publicationId)
            .order('created_at', { ascending: false }).limit(1).maybeSingle();

        const last = likes[0];
        if (!last) {
            if (existing) await supabaseAdmin.from('notifications').delete().eq('id', existing.id);
            return;
        }
        const others = (count ?? 1) - 1;
        const name = (last.liker as unknown as { full_name: string } | null)?.full_name || 'Alguien';
        const title = others === 0 ? `A ${name} le gustó tu publicación`
            : `A ${name} y ${others === 1 ? 'una persona más' : `${others} personas más`} les gustó tu publicación`;
        const fields = { title, content: title, body: publication.content.slice(0, 140), actor_id: last.user_id };

        // Quitar un «me gusta» solo corrige el texto; uno nuevo vuelve a marcarlo sin leer
        if (likedBy === null || likedBy === publication.user_id) {
            if (existing) await supabaseAdmin.from('notifications').update(fields).eq('id', existing.id);
            return;
        }
        const fresh = { ...fields, is_read: false, created_at: new Date().toISOString() };
        const { error: saveError } = existing
            ? await supabaseAdmin.from('notifications').update(fresh).eq('id', existing.id)
            : await supabaseAdmin.from('notifications').insert({ ...fresh, user_id: publication.user_id, type: 'like', reference_id: publicationId });
        if (saveError) throw saveError;
        // Solo el primero suena en el celular: diez «me gusta» no son diez avisos
        if (!existing) await sendPush(publication.user_id, 'like', { title, body: fields.body, url: `/post/${publicationId}`, tag: `like-${publicationId}` });
    })());
}

/** Correo opcional: respeta el ajuste «Recibir avisos por correo». */
export async function sendOptionalEmail(userId: string, subject: string, html: string): Promise<boolean> {
    const [{ data: profile }, { data: settings }] = await Promise.all([
        supabaseAdmin.from('profiles').select('email, is_banned').eq('id', userId).maybeSingle(),
        supabaseAdmin.from('user_settings').select('notification_email').eq('user_id', userId).maybeSingle(),
    ]);
    if (!profile?.email || profile.is_banned || settings?.notification_email === false) return false;
    await sendEmail(profile.email, subject, html);
    return true;
}
