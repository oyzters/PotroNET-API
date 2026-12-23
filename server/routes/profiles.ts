import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser, requireAdmin } from '../lib/auth';
import { serverError, text } from '../lib/http';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const PUBLIC_FIELDS = 'id, full_name, avatar_url, cover_url, bio, career_id, semester, role, reputation, interests, created_at, followers_count, following_count, friends_count, schedule_visibility, is_banned, career:careers(id, name)';
const MAX_BIO = 150;
const MAX_INTERESTS = 10;

// GET /profiles/suggestions — gente que aún no sigues; primero la de tu carrera
export async function profileSuggestions(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 10, 1), 20);
    try {
        const [{ data: follows }, { data: me }] = await Promise.all([
            supabaseAdmin.from('follows').select('following_id').eq('follower_id', user.id),
            supabaseAdmin.from('profiles').select('career_id').eq('id', user.id).single(),
        ]);
        const excluded = new Set([user.id, ...(follows || []).map(f => f.following_id)]);
        const fields = 'id, full_name, avatar_url, career:careers(id, name)';

        // Se piden de más porque los que ya sigues se descartan aquí y no en la URL.
        const pick = async (sameCareer: boolean) => {
            let query = supabaseAdmin.from('profiles').select(fields)
                .eq('is_banned', false)
                .order('followers_count', { ascending: false })
                .limit(limit + excluded.size);
            if (me?.career_id) {
                query = sameCareer
                    ? query.eq('career_id', me.career_id)
                    : query.or(`career_id.neq.${me.career_id},career_id.is.null`);
            }
            const { data, error } = await query;
            if (error) throw error;
            return (data || []).filter(p => !excluded.has(p.id));
        };

        const profiles = me?.career_id ? await pick(true) : [];
        if (profiles.length < limit) profiles.push(...await pick(false));
        return res.status(200).json({ profiles: profiles.slice(0, limit) });
    } catch (err) { return serverError(res, err); }
}

/** Solo imágenes que la persona subió a su propia carpeta. */
function isOwnImage(value: unknown, bucket: 'avatars' | 'covers', userId: string): boolean {
    if (value === null || value === '') return true;
    if (typeof value !== 'string') return false;
    return value.startsWith(`${process.env.SUPABASE_URL?.replace(/\/$/, '')}/storage/v1/object/public/${bucket}/${userId}/`);
}

function readUpdates(body: Record<string, unknown>, userId: string): { updates: Record<string, unknown> } | { error: string } {
    const updates: Record<string, unknown> = {};
    if (body.full_name !== undefined) {
        const name = text(body.full_name).replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 80) return { error: 'Escribe tu nombre, de 2 a 80 caracteres' };
        updates.full_name = name;
    }
    if (body.bio !== undefined) {
        const bio = text(body.bio);
        if (bio.length > MAX_BIO) return { error: `La biografía acepta hasta ${MAX_BIO} caracteres` };
        updates.bio = bio;
    }
    if (body.career_id !== undefined) {
        if (body.career_id && !isValidUUID(body.career_id)) return { error: 'Carrera inválida' };
        updates.career_id = body.career_id || null;
    }
    if (body.semester !== undefined) {
        const semester = body.semester === null || body.semester === '' ? null : Number(body.semester);
        if (semester !== null && (!Number.isInteger(semester) || semester < 1 || semester > 12)) return { error: 'El semestre va del 1 al 12' };
        updates.semester = semester;
    }
    if (body.interests !== undefined) {
        const interests = Array.isArray(body.interests) ? [...new Set(body.interests.map(text).filter(Boolean))] : null;
        if (!interests || interests.length > MAX_INTERESTS || interests.some(i => i.length > 30))
            return { error: `Agrega hasta ${MAX_INTERESTS} intereses de 30 caracteres` };
        updates.interests = interests;
    }
    if (body.avatar_url !== undefined) {
        if (!isOwnImage(body.avatar_url, 'avatars', userId)) return { error: 'Sube la foto desde la app' };
        updates.avatar_url = body.avatar_url;
    }
    if (body.cover_url !== undefined) {
        if (!isOwnImage(body.cover_url, 'covers', userId)) return { error: 'Sube la portada desde la app' };
        updates.cover_url = body.cover_url;
    }
    if (body.schedule_visibility !== undefined) {
        if (!['public', 'followers', 'private'].includes(String(body.schedule_visibility))) return { error: 'Privacidad de horario inválida' };
        updates.schedule_visibility = body.schedule_visibility;
    }
    return Object.keys(updates).length > 0 ? { updates } : { error: 'No hay datos para actualizar' };
}

// GET|PATCH /profiles/:id
export async function profileById(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID de perfil inválido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    if (req.method === 'GET') {
        // El correo solo lo ve su dueño
        const fields = user.id === id ? '*, career:careers(id, name)' : PUBLIC_FIELDS;
        const { data, error } = await supabaseAdmin.from('profiles').select(fields as typeof PUBLIC_FIELDS).eq('id', id).maybeSingle();
        if (error) throw error;
        if (!data || (data.is_banned && !requireAdmin(user))) return res.status(404).json({ error: 'Perfil no encontrado' });
        return res.status(200).json({ profile: data });
    }

    if (req.method === 'PATCH') {
        if (user.id !== id) return res.status(403).json({ error: 'Solo puedes editar tu propio perfil' });
        const result = readUpdates(req.body ?? {}, id);
        if ('error' in result) return res.status(400).json(result);
        const { data, error } = await supabaseAdmin
            .from('profiles').update(result.updates).eq('id', id).select('*, career:careers(id, name)').single();
        if (error?.code === '23503') return res.status(400).json({ error: 'Esa carrera ya no existe' });
        if (error) throw error;
        return res.status(200).json({ profile: data });
    }

    return res.status(405).json({ error: 'Method not allowed' });
}
