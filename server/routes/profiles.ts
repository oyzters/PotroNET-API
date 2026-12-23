import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin, createSupabaseClient } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

// GET /profiles
export async function profilesList(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    try {
        const supabase = createSupabaseClient(req.headers.authorization);
        const search = req.query.search as string;
        let query = supabase
            .from('profiles')
            .select(`id, full_name, avatar_url, email, bio, semester, reputation, role, career:careers(id, name)`)
            .eq('is_banned', false).order('full_name');
        if (search) query = query.or(`full_name.ilike.%${search}%,email.ilike.%${search}%`);
        const { data, error } = await query.limit(50);
        if (error) return res.status(400).json({ error: error.message });
        return res.status(200).json({ profiles: data });
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}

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
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}

// GET|PATCH /profiles/:id
export async function profileById(req: VercelRequest, res: VercelResponse, id: string) {
    if (req.method === 'GET') return profileGet(res, id);
    if (req.method === 'PATCH') return profilePatch(req, res, id);
    return res.status(405).json({ error: 'Method not allowed' });
}

async function profileGet(res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID de perfil inválido' });
    try {
        const { data, error } = await supabaseAdmin
            .from('profiles').select(`*, career:careers(id, name)`).eq('id', id).single();
        if (error || !data) return res.status(404).json({ error: 'Perfil no encontrado' });
        return res.status(200).json({ profile: data });
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}

async function profilePatch(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID de perfil inválido' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (user.id !== id) return res.status(403).json({ error: 'Solo puedes editar tu propio perfil' });

    const { full_name, bio, career_id, semester, interests, avatar_url, cover_url, schedule_visibility } = req.body;
    const updates: Record<string, unknown> = {};
    if (full_name !== undefined) updates.full_name = full_name;
    if (bio !== undefined) updates.bio = bio;
    if (career_id !== undefined) updates.career_id = career_id;
    if (semester !== undefined) updates.semester = semester;
    if (interests !== undefined) updates.interests = interests;
    if (avatar_url !== undefined) updates.avatar_url = avatar_url;
    if (cover_url !== undefined) updates.cover_url = cover_url;
    if (schedule_visibility !== undefined) {
        if (!['public', 'followers', 'private'].includes(schedule_visibility))
            return res.status(400).json({ error: 'schedule_visibility inválido' });
        updates.schedule_visibility = schedule_visibility;
    }

    if (Object.keys(updates).length === 0)
        return res.status(400).json({ error: 'No hay datos para actualizar' });

    try {
        const supabase = createSupabaseClient(req.headers.authorization);
        const { data, error } = await supabase
            .from('profiles').update(updates).eq('id', id).select(`*, career:careers(id, name)`).single();
        if (error) return res.status(400).json({ error: error.message });
        return res.status(200).json({ profile: data });
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}
