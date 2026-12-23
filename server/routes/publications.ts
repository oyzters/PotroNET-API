import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabase';
import { validateContent } from '../lib/moderation';
import { notify, syncLikeNotice } from '../lib/notify';
import { paging, serverError } from '../lib/http';
import { buildPublicUrl, deleteFiles, isRealMedia } from '../lib/r2';
import { isValidUUID } from '../lib/validate';

const MEDIA_KEY = /^posts\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+$/;

/** Las etiquetas son los #temas del texto, así nunca se desfasan al editar. */
function hashtagsIn(text: string): string[] {
    return [...new Set([...text.matchAll(/#([\p{L}\p{N}_]+)/gu)].map(match => match[1].toLowerCase()))];
}

// GET|POST /publications
export async function publicationsIndex(req: VercelRequest, res: VercelResponse) {
    if (req.method === 'GET') return publicationsGet(req, res);
    if (req.method === 'POST') return publicationsPost(req, res);
    return res.status(405).json({ error: 'Method not allowed' });
}

async function publicationsGet(req: VercelRequest, res: VercelResponse) {
    try {
        const user = await getAuthUser(req);
        const { page, limit, from: offset } = paging(req);
        const tag = req.query.tag as string;
        const userId = req.query.user_id as string;

        let query = supabaseAdmin
            .from('publications')
            .select(`*, author:profiles!publications_user_id_fkey!inner(id, full_name, avatar_url, role)`, { count: 'exact' })
            .eq('author.is_banned', false)
            .order('created_at', { ascending: false }).range(offset, offset + limit - 1);

        if (tag) query = query.contains('tags', [tag]);
        // Solo lo que tiene foto o video: Reels y Explorar
        if (req.query.media === 'true') query = query.or('image_url.not.is.null,media.neq.[]');
        if (userId) {
            if (!isValidUUID(userId)) return res.status(400).json({ error: 'user_id inválido' });
            query = query.eq('user_id', userId);
        }

        const { data, error, count } = await query;
        if (error) throw error;

        // Enrich with user_liked for the current user
        let publications = data || [];
        if (user && publications.length > 0) {
            const pubIds = publications.map((p: any) => p.id);
            const { data: likes } = await supabaseAdmin
                .from('publication_likes')
                .select('publication_id')
                .eq('user_id', user.id)
                .in('publication_id', pubIds);
            const likedSet = new Set((likes || []).map((l: any) => l.publication_id));
            publications = publications.map((p: any) => ({ ...p, user_liked: likedSet.has(p.id) }));
        }

        return res.status(200).json({
            publications,
            pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
        });
    } catch (err) { return serverError(res, err); }
}

async function publicationsPost(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { content, media } = req.body || {};
    const contentStr = typeof content === 'string' ? content : '';
    const trimmedContent = contentStr.trim();

    // Solo archivos subidos por la app: la URL sale de la llave, nunca del cliente
    const incoming: any[] = Array.isArray(media) ? media.slice(0, 4) : [];
    if (incoming.some(m => typeof m?.key !== 'string' || !MEDIA_KEY.test(m.key) || !['image', 'video'].includes(m.type))) {
        return res.status(400).json({ error: 'Archivo inválido' });
    }
    const cleanMedia = incoming.map(m => ({ type: m.type as string, key: m.key as string, url: buildPublicUrl(m.key) }));

    if (!trimmedContent && cleanMedia.length === 0) {
        return res.status(400).json({ error: 'El contenido es requerido' });
    }
    if (contentStr.length > 500) {
        return res.status(400).json({ error: 'El contenido no puede exceder 500 caracteres' });
    }
    if (trimmedContent) {
        const moderation = validateContent(contentStr);
        if (!moderation.valid) return res.status(400).json({ error: moderation.reason });
    }

    try {
        const checked = await Promise.all(cleanMedia.map(m => isRealMedia(m.key, m.type)));
        if (checked.includes(false)) return res.status(400).json({ error: 'No pudimos leer uno de los archivos. Vuelve a subirlo.' });
        const insertData: Record<string, unknown> = {
            user_id: user.id,
            content: trimmedContent,
            tags: hashtagsIn(trimmedContent),
            media: cleanMedia,
        };
        // Legacy compat
        if (cleanMedia.length > 0 && cleanMedia[0].type === 'image') insertData.image_url = cleanMedia[0].url;
        const { data, error } = await supabaseAdmin
            .from('publications')
            .insert(insertData)
            .select(`*, author:profiles!publications_user_id_fkey(id, full_name, avatar_url, role)`)
            .single();
        if (error) throw error;
        return res.status(201).json({ publication: data });
    } catch (err) { return serverError(res, err); }
}

// GET|PATCH|DELETE /publications/:id
export async function publicationById(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID de publicación inválido' });

    if (req.method === 'GET') {
        try {
            const { data, error } = await supabaseAdmin
                .from('publications')
                .select(`*, author:profiles!publications_user_id_fkey(id, full_name, avatar_url, role)`)
                .eq('id', id).single();
            if (error || !data) return res.status(404).json({ error: 'Publicación no encontrada' });
            const user = await getAuthUser(req);
            const { data: like } = user
                ? await supabaseAdmin.from('publication_likes').select('user_id').eq('user_id', user.id).eq('publication_id', id).maybeSingle()
                : { data: null };
            return res.status(200).json({ publication: { ...data, user_liked: !!like } });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const user = await getAuthUser(req);
        if (!user) return res.status(401).json({ error: 'No autenticado' });

        const { content } = req.body;
        const contentStr = typeof content === 'string' ? content : '';
        const trimmedContent = contentStr.trim();

        if (!trimmedContent) return res.status(400).json({ error: 'El contenido es requerido' });
        if (contentStr.length > 500) return res.status(400).json({ error: 'El contenido no puede exceder 500 caracteres' });

        const moderation = validateContent(contentStr);
        if (!moderation.valid) return res.status(400).json({ error: moderation.reason });

        try {
            const { data: pub } = await supabaseAdmin
                .from('publications').select('user_id, created_at').eq('id', id).single();
            if (!pub) return res.status(404).json({ error: 'Publicación no encontrada' });
            if (pub.user_id !== user.id) return res.status(403).json({ error: 'No tienes permisos para editar esta publicación' });

            const ageMs = Date.now() - new Date(pub.created_at).getTime();
            if (ageMs > 60 * 60 * 1000) {
                return res.status(403).json({ error: 'Solo puedes editar una publicación durante la primera hora' });
            }

            const { data, error } = await supabaseAdmin
                .from('publications')
                .update({ content: trimmedContent, tags: hashtagsIn(trimmedContent), is_edited: true, updated_at: new Date().toISOString() })
                .eq('id', id)
                .select(`*, author:profiles!publications_user_id_fkey(id, full_name, avatar_url, role)`)
                .single();

            if (error) throw error;
            return res.status(200).json({ publication: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'DELETE') {
        const user = await getAuthUser(req);
        if (!user) return res.status(401).json({ error: 'No autenticado' });

        try {
            const { data: pub } = await supabaseAdmin.from('publications').select('user_id, media').eq('id', id).maybeSingle();
            if (!pub) return res.status(404).json({ error: 'Publicación no encontrada' });
            if (pub.user_id !== user.id && user.role === 'user')
                return res.status(403).json({ error: 'No tienes permisos para eliminar esta publicación' });

            const { error } = await supabaseAdmin.from('publications').delete().eq('id', id);
            if (error) throw error;
            const media: { key?: string }[] = Array.isArray(pub.media) ? pub.media : [];
            await deleteFiles(media.flatMap(m => m.key && MEDIA_KEY.test(m.key) ? [m.key] : []));
            return res.status(200).json({ message: 'Publicación eliminada' });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

// GET /publications/:id/likes — list users who liked (owner only, requires show_likes_to_owner)
// POST /publications/:id/likes — toggle like
export async function publicationLike(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID de publicación inválido' });
    if (req.method === 'GET') return publicationLikersGet(req, res, id);
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const { data: existing } = await supabaseAdmin
            .from('publication_likes').select('user_id').eq('user_id', user.id).eq('publication_id', id).maybeSingle();

        if (existing) {
            const { error } = await supabaseAdmin.from('publication_likes').delete().eq('user_id', user.id).eq('publication_id', id);
            if (error) throw error;
            syncLikeNotice(id, null);
            return res.status(200).json({ liked: false });
        } else {
            const { error } = await supabaseAdmin.from('publication_likes').insert({ user_id: user.id, publication_id: id });
            if (error?.code === '23503') return res.status(404).json({ error: 'Esta publicación ya no existe' });
            // 23505: dos toques seguidos, ya quedó registrado
            if (error && error.code !== '23505') throw error;
            syncLikeNotice(id, user.id);
            return res.status(200).json({ liked: true });
        }
    } catch (err) { return serverError(res, err); }
}

async function publicationLikersGet(req: VercelRequest, res: VercelResponse, id: string) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const { data: pub } = await supabaseAdmin.from('publications').select('user_id').eq('id', id).single();
        if (!pub) return res.status(404).json({ error: 'Publicación no encontrada' });
        if (pub.user_id !== user.id) return res.status(403).json({ error: 'Solo el autor puede ver los likes' });

        const { data: settings } = await supabaseAdmin
            .from('user_settings').select('show_likes_to_owner').eq('user_id', user.id).maybeSingle();
        if (settings && settings.show_likes_to_owner === false) {
            return res.status(403).json({ error: 'Función desactivada en configuración' });
        }

        const { page, limit, from: offset } = paging(req, 30);

        const { data: likes, count, error } = await supabaseAdmin
            .from('publication_likes')
            .select('user_id, created_at', { count: 'exact' })
            .eq('publication_id', id)
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) throw error;

        const userIds = (likes || []).map((l: any) => l.user_id);
        let likers: any[] = [];
        if (userIds.length > 0) {
            const { data: profiles } = await supabaseAdmin
                .from('profiles')
                .select('id, full_name, avatar_url')
                .in('id', userIds);
            const profileMap = new Map((profiles || []).map((p: any) => [p.id, p]));
            likers = userIds.map((uid: string) => profileMap.get(uid)).filter(Boolean);
        }

        return res.status(200).json({
            likers,
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        });
    } catch (err) { return serverError(res, err); }
}

// GET /publications/:id/comments, POST /publications/:id/comments
export async function publicationComments(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID de publicación inválido' });
    if (req.method === 'GET') return commentsGet(req, res, id);
    if (req.method === 'POST') return commentsPost(req, res, id);
    return res.status(405).json({ error: 'Method not allowed' });
}

// DELETE /publications/:id/comments/:commentId — quien lo escribió o quien publicó
export async function publicationCommentById(req: VercelRequest, res: VercelResponse, id: string, commentId: string) {
    if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
    if (!isValidUUID(id) || !isValidUUID(commentId)) return res.status(400).json({ error: 'ID inválido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { data: comment } = await supabaseAdmin
        .from('publication_comments')
        .select('user_id, publication:publications!inner(user_id)')
        .eq('id', commentId).eq('publication_id', id).maybeSingle();
    if (!comment) return res.status(404).json({ error: 'Comentario no encontrado' });

    const publicationOwner = (comment.publication as unknown as { user_id: string }).user_id;
    if (comment.user_id !== user.id && publicationOwner !== user.id)
        return res.status(403).json({ error: 'No tienes permisos para eliminar este comentario' });

    const { error } = await supabaseAdmin.from('publication_comments').delete().eq('id', commentId);
    if (error) return res.status(500).json({ error: 'No se pudo eliminar el comentario' });
    return res.status(200).json({ message: 'Comentario eliminado' });
}

async function commentsGet(req: VercelRequest, res: VercelResponse, publicationId: string) {
    try {
        const { page, limit, from: offset } = paging(req);

        const { data, error, count } = await supabaseAdmin
            .from('publication_comments')
            .select('*, author:profiles!publication_comments_user_id_fkey!inner(id, full_name, avatar_url)', { count: 'exact' })
            .eq('author.is_banned', false)
            .eq('publication_id', publicationId)
            .order('created_at', { ascending: true })
            .range(offset, offset + limit - 1);

        if (error) throw error;
        return res.status(200).json({
            comments: data || [],
            pagination: { page, totalPages: Math.ceil((count || 0) / limit), total: count || 0 },
        });
    } catch (err) { return serverError(res, err); }
}

async function commentsPost(req: VercelRequest, res: VercelResponse, publicationId: string) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { content } = req.body;
    if (typeof content !== 'string' || !content.trim()) return res.status(400).json({ error: 'El contenido es requerido' });
    if (content.length > 500) return res.status(400).json({ error: 'El comentario no puede exceder 500 caracteres' });
    const moderation = validateContent(content);
    if (!moderation.valid) return res.status(400).json({ error: moderation.reason });

    try {
        const { data, error } = await supabaseAdmin
            .from('publication_comments')
            .insert({ publication_id: publicationId, user_id: user.id, content: content.trim() })
            .select('*, author:profiles!publication_comments_user_id_fkey(id, full_name, avatar_url)')
            .single();

        if (error) throw error;

        const { data: publication } = await supabaseAdmin.from('publications').select('user_id').eq('id', publicationId).single();
        if (publication) {
            notify({
                userId: publication.user_id, actorId: user.id, type: 'comment', referenceId: publicationId,
                title: `${data.author.full_name} comentó tu publicación`, body: [...content.trim()].slice(0, 140).join(''), url: `/post/${publicationId}`,
            });
        }
        return res.status(201).json({ comment: data });
    } catch (err) { return serverError(res, err); }
}
