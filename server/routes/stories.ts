import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { areFriends, getFriendIds } from '../lib/friends';
import { validateContent } from '../lib/moderation';
import { buildPublicUrl, deleteFiles } from '../lib/r2';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE = 20;
const MAX_OVERLAYS = 5;
const MAX_OVERLAY_TEXT = 200;
const MAX_MENTIONS = 10;
const MEDIA_KEY = /^stories\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const STORY_FIELDS = 'id, user_id, media_url, media_type, created_at, expires_at, text_overlays';
const AUTHOR = 'author:profiles!user_id(id, full_name, avatar_url, is_banned)';

interface Mention { userId: string; displayName: string }
interface Overlay { id: string; text: string; x: number; y: number; color: string; mentions: Mention[] }

function serverError(res: VercelResponse, where: string, err: unknown) {
    console.error(`${where}:`, err);
    return res.status(500).json({ error: 'Error interno del servidor' });
}

/** Una historia vigente que esta persona puede ver: propia o de una amistad. */
async function getVisibleStory(storyId: string, userId: string) {
    const { data: story } = await supabaseAdmin
        .from('stories').select('id, user_id')
        .eq('id', storyId).gt('expires_at', new Date().toISOString()).maybeSingle();
    if (!story) return null;
    return story.user_id === userId || await areFriends(story.user_id, userId) ? story : null;
}

// GET /stories/feed — historias vigentes propias y de amistades, agrupadas por persona
export async function storiesFeed(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const { data: stories, error } = await supabaseAdmin
            .from('stories').select(`${STORY_FIELDS}, ${AUTHOR}`)
            .in('user_id', [user.id, ...await getFriendIds(user.id)])
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: true });
        if (error) throw error;
        if (!stories.length) return res.status(200).json({ stories: [] });

        const ids = stories.map(s => s.id);
        const [views, reactions] = await Promise.all([
            supabaseAdmin.from('story_views').select('story_id').eq('viewer_id', user.id).in('story_id', ids),
            supabaseAdmin.from('story_reactions').select('story_id').eq('user_id', user.id).in('story_id', ids),
        ]);
        const viewed = new Set((views.data || []).map(v => v.story_id));
        const reacted = new Set((reactions.data || []).map(r => r.story_id));

        const groups = new Map<string, any>();
        for (const { author, ...story } of stories as any[]) {
            if (!author || author.is_banned) continue;
            const isOwn = story.user_id === user.id;
            let group = groups.get(story.user_id);
            if (!group) {
                group = {
                    user_id: story.user_id,
                    user: { id: author.id, full_name: author.full_name, avatar_url: author.avatar_url },
                    stories: [], all_viewed: true, is_own: isOwn,
                };
                groups.set(story.user_id, group);
            }
            const seen = isOwn || viewed.has(story.id);
            group.stories.push({ ...story, viewed: seen, reacted: reacted.has(story.id) });
            if (!seen) group.all_viewed = false;
        }

        // Primero la propia, luego las que faltan por ver, y dentro de cada grupo las más recientes
        const latest = (group: any) => group.stories[group.stories.length - 1].created_at as string;
        const ordered = [...groups.values()].sort((a, b) =>
            Number(b.is_own) - Number(a.is_own)
            || Number(a.all_viewed) - Number(b.all_viewed)
            || latest(b).localeCompare(latest(a)));
        return res.status(200).json({ stories: ordered });
    } catch (err) { return serverError(res, 'storiesFeed', err); }
}

function clampPercent(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), 100) : 50;
}

/** Se guarda solo lo que la app sabe pintar; lo demás se descarta. */
function parseOverlays(raw: unknown): Overlay[] {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, MAX_OVERLAYS).flatMap((item: any, index) => {
        const text = typeof item?.text === 'string' ? item.text.trim().slice(0, MAX_OVERLAY_TEXT) : '';
        if (!text) return [];
        const mentions: Mention[] = (Array.isArray(item.mentions) ? item.mentions : [])
            .filter((m: any) => typeof m?.userId === 'string' && isValidUUID(m.userId)
                && typeof m.displayName === 'string' && text.includes(`@${m.displayName}`))
            .slice(0, MAX_MENTIONS)
            .map((m: any) => ({ userId: m.userId, displayName: m.displayName }));
        return [{
            id: String(index), text, mentions,
            x: clampPercent(item.x), y: clampPercent(item.y),
            color: HEX_COLOR.test(item.color) ? item.color : '#ffffff',
        }];
    });
}

// POST /stories
export async function storiesCreate(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { media_key, media_type, text_overlays } = req.body || {};
    if (typeof media_key !== 'string' || !MEDIA_KEY.test(media_key)) return res.status(400).json({ error: 'Archivo inválido' });
    if (!['image', 'video'].includes(media_type)) return res.status(400).json({ error: 'El archivo debe ser una foto o un video' });

    let overlays = parseOverlays(text_overlays);
    for (const overlay of overlays) {
        const moderation = validateContent(overlay.text);
        if (!moderation.valid) return res.status(400).json({ error: moderation.reason });
    }

    try {
        const [{ count }, { count: reused }] = await Promise.all([
            supabaseAdmin.from('stories').select('id', { count: 'exact', head: true })
                .eq('user_id', user.id).gt('expires_at', new Date().toISOString()),
            supabaseAdmin.from('stories').select('id', { count: 'exact', head: true }).eq('media_key', media_key),
        ]);
        if ((count || 0) >= MAX_ACTIVE) return res.status(400).json({ error: `Puedes tener hasta ${MAX_ACTIVE} historias a la vez` });
        if (reused) return res.status(400).json({ error: 'Archivo inválido' });

        // Solo se menciona a amistades: son las únicas que pueden ver la historia
        const friendIds = new Set(await getFriendIds(user.id));
        overlays = overlays.map(o => ({ ...o, mentions: o.mentions.filter(m => friendIds.has(m.userId)) }));

        const { data: story, error } = await supabaseAdmin.from('stories').insert({
            user_id: user.id,
            media_key, media_type,
            media_url: buildPublicUrl(media_key),
            text_overlays: overlays,
            expires_at: new Date(Date.now() + DURATION_MS).toISOString(),
        }).select(STORY_FIELDS).single();
        if (error) throw error;

        const mentioned = [...new Set(overlays.flatMap(o => o.mentions.map(m => m.userId)))];
        if (mentioned.length > 0) {
            const { data: author } = await supabaseAdmin.from('profiles').select('full_name').eq('id', user.id).single();
            const title = `${author?.full_name || 'Alguien'} te mencionó en su historia`;
            const results = await Promise.all([
                supabaseAdmin.from('story_mentions').insert(mentioned.map(id => ({ story_id: story.id, mentioned_user_id: id }))),
                supabaseAdmin.from('notifications').insert(mentioned.map(id => ({
                    user_id: id, type: 'system', title, content: title,
                    body: 'Tienes 24 horas para verla', reference_id: story.id, is_read: false,
                }))),
            ]);
            results.forEach(r => { if (r.error) console.error('storiesCreate mentions:', r.error); });
        }

        return res.status(201).json({ story: { ...story, viewed: true, reacted: false } });
    } catch (err) { return serverError(res, 'storiesCreate', err); }
}

// DELETE /stories/:id
export async function storiesDelete(req: VercelRequest, res: VercelResponse, storyId: string) {
    if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
    if (!isValidUUID(storyId)) return res.status(400).json({ error: 'ID inválido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const { data, error } = await supabaseAdmin
            .from('stories').delete().eq('id', storyId).eq('user_id', user.id).select('media_key').maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Historia no encontrada' });
        await deleteFiles([data.media_key].filter(key => MEDIA_KEY.test(key)));
        return res.status(200).json({ ok: true });
    } catch (err) { return serverError(res, 'storiesDelete', err); }
}

// POST /stories/:id/view
export async function storiesMarkViewed(req: VercelRequest, res: VercelResponse, storyId: string) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!isValidUUID(storyId)) return res.status(400).json({ error: 'ID inválido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const story = await getVisibleStory(storyId, user.id);
        if (!story) return res.status(404).json({ error: 'Historia no encontrada' });
        if (story.user_id !== user.id) {
            const { error } = await supabaseAdmin.from('story_views').upsert(
                { story_id: storyId, viewer_id: user.id },
                { onConflict: 'story_id,viewer_id', ignoreDuplicates: true },
            );
            if (error) throw error;
        }
        return res.status(200).json({ ok: true });
    } catch (err) { return serverError(res, 'storiesMarkViewed', err); }
}

// POST /stories/:id/react — { reacted: boolean }
export async function storiesReact(req: VercelRequest, res: VercelResponse, storyId: string) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!isValidUUID(storyId)) return res.status(400).json({ error: 'ID inválido' });
    if (typeof req.body?.reacted !== 'boolean') return res.status(400).json({ error: 'reacted es requerido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const story = await getVisibleStory(storyId, user.id);
        if (!story || story.user_id === user.id) return res.status(404).json({ error: 'Historia no encontrada' });
        const { reacted } = req.body;
        const { error } = reacted
            ? await supabaseAdmin.from('story_reactions').upsert(
                { story_id: storyId, user_id: user.id }, { onConflict: 'story_id,user_id', ignoreDuplicates: true })
            : await supabaseAdmin.from('story_reactions').delete().eq('story_id', storyId).eq('user_id', user.id);
        if (error) throw error;
        return res.status(200).json({ reacted });
    } catch (err) { return serverError(res, 'storiesReact', err); }
}

// GET /stories/:id/viewers — solo quien la publicó
export async function storiesViewers(req: VercelRequest, res: VercelResponse, storyId: string) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!isValidUUID(storyId)) return res.status(400).json({ error: 'ID inválido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const { data: story } = await supabaseAdmin.from('stories').select('user_id').eq('id', storyId).maybeSingle();
        if (!story || story.user_id !== user.id) return res.status(404).json({ error: 'Historia no encontrada' });

        const [views, reactions] = await Promise.all([
            supabaseAdmin.from('story_views')
                .select('viewed_at:created_at, viewer:profiles!viewer_id(id, full_name, avatar_url)')
                .eq('story_id', storyId).order('created_at', { ascending: false }),
            supabaseAdmin.from('story_reactions').select('user_id').eq('story_id', storyId),
        ]);
        if (views.error) throw views.error;
        if (reactions.error) throw reactions.error;

        const reacted = new Set(reactions.data.map(r => r.user_id));
        const viewers = (views.data as any[]).filter(v => v.viewer)
            .map(v => ({ ...v.viewer, viewed_at: v.viewed_at, reacted: reacted.has(v.viewer.id) }));
        return res.status(200).json({ viewers });
    } catch (err) { return serverError(res, 'storiesViewers', err); }
}

/** Borra las historias vencidas con sus archivos. La llama la tarea diaria. */
export async function purgeExpiredStories(): Promise<number> {
    const { data, error } = await supabaseAdmin
        .from('stories').delete().lt('expires_at', new Date().toISOString()).select('media_key');
    if (error) throw error;
    await deleteFiles(data.map(s => s.media_key).filter(key => MEDIA_KEY.test(key)));
    return data.length;
}
