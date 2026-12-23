import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const STATUSES = ['NO_CURSADA', 'CURSANDO', 'APROBADA', 'REPROBADA'];
const MAX_CHANGES = 200;

// GET /subjects?career_id=
export async function subjectsIndex(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const careerId = req.query.career_id;
    if (!isValidUUID(careerId)) return res.status(400).json({ error: 'Carrera inválida' });

    const { data, error } = await supabaseAdmin.from('career_subjects').select('*')
        .eq('career_id', careerId).order('semester').order('name');
    if (error) throw error;
    return res.status(200).json({ subjects: data });
}

// GET|PATCH /subjects/user
export async function subjectsUser(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    if (req.method === 'GET') {
        const userId = req.query.user_id ?? user.id;
        if (!isValidUUID(userId)) return res.status(400).json({ error: 'Persona inválida' });
        let query = supabaseAdmin.from('user_subjects').select('subject_id, status').eq('user_id', userId);
        // Las materias reprobadas solo las ve su dueño
        if (userId !== user.id) query = query.neq('status', 'REPROBADA');
        const { data, error } = await query;
        if (error) throw error;
        return res.status(200).json({ user_subjects: data });
    }

    if (req.method === 'PATCH') {
        // Una materia, o varias a la vez como { statuses: { <materia>: <estado> } }
        const { subject_id, status, statuses } = req.body ?? {};
        const changes = Object.entries<string>(statuses && typeof statuses === 'object' ? statuses : { [subject_id]: status });
        if (changes.length === 0 || changes.length > MAX_CHANGES) return res.status(400).json({ error: 'No hay cambios que guardar' });
        if (changes.some(([id, value]) => !isValidUUID(id) || !STATUSES.includes(value)))
            return res.status(400).json({ error: 'Materia o estado inválido' });

        const cleared = changes.filter(([, value]) => value === 'NO_CURSADA').map(([id]) => id);
        const marked = changes.filter(([, value]) => value !== 'NO_CURSADA');
        if (cleared.length > 0) {
            const { error } = await supabaseAdmin.from('user_subjects').delete().eq('user_id', user.id).in('subject_id', cleared);
            if (error) throw error;
        }
        if (marked.length > 0) {
            const { error } = await supabaseAdmin.from('user_subjects').upsert(
                marked.map(([id, value]) => ({ user_id: user.id, subject_id: id, status: value })),
                { onConflict: 'user_id,subject_id' },
            );
            if (error?.code === '23503') return res.status(404).json({ error: 'Esa materia ya no existe' });
            if (error) throw error;
        }
        return res.status(200).json({ message: 'Guardado' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
}
