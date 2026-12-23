import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabase';

const VARIANTS: Record<string, string> = { a: 'aáàä', e: 'eéèë', i: 'iíìï', o: 'oóòö', u: 'uúùü', n: 'nñ' };

/** Expresión para el operador imatch que encuentra «José» al escribir «jose». */
function accentPattern(text: string): string {
    return text
        .normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/[aeioun]/g, letter => `[${VARIANTS[letter]}]`);
}

// GET /search?q= — con # busca publicaciones con esa etiqueta
export async function searchAll(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const q = String(req.query.q || '').trim().slice(0, 80);
    const tag = q.startsWith('#') ? q.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '') : null;
    if ((tag ?? q).length < 2) return res.status(400).json({ error: 'Escribe al menos 2 caracteres' });

    try {
        const pattern = accentPattern(q);
        const publications = supabaseAdmin
            .from('publications')
            .select('*, author:profiles!publications_user_id_fkey!inner(id, full_name, avatar_url, role)')
            .eq('author.is_banned', false)
            .order('created_at', { ascending: false }).limit(20);

        const [pubs, users, professors, resources, tutoring] = await Promise.all([
            tag ? publications.contains('tags', [tag]) : publications.filter('content', 'imatch', pattern),
            tag ? null : supabaseAdmin.from('profiles').select('id, full_name, avatar_url, career:careers(id, name)')
                .eq('is_banned', false).filter('full_name', 'imatch', pattern).order('full_name').limit(20),
            tag ? null : supabaseAdmin.from('professors').select('id, full_name, department, avg_rating, total_reviews, career:careers(id, name)')
                .eq('is_approved', true).filter('full_name', 'imatch', pattern).order('full_name').limit(20),
            tag ? null : supabaseAdmin.from('resources').select('id, title, resource_type, subject_name, career:careers(id, name)')
                .filter('title', 'imatch', pattern).limit(20),
            tag ? null : supabaseAdmin.from('tutoring_offers').select('id, subject_name, description, tutor:profiles!tutoring_offers_tutor_id_fkey(id, full_name, avatar_url)')
                .eq('is_active', true).filter('subject_name', 'imatch', pattern).limit(20),
        ]);
        for (const result of [pubs, users, professors, resources, tutoring]) if (result?.error) throw result.error;

        let found = pubs.data as any[];
        if (found.length > 0) {
            const { data: likes } = await supabaseAdmin.from('publication_likes').select('publication_id')
                .eq('user_id', user.id).in('publication_id', found.map(p => p.id));
            const liked = new Set((likes || []).map(l => l.publication_id));
            found = found.map(p => ({ ...p, user_liked: liked.has(p.id) }));
        }

        return res.status(200).json({
            publications: found, users: users?.data ?? [], professors: professors?.data ?? [],
            resources: resources?.data ?? [], tutoring: tutoring?.data ?? [],
        });
    } catch (err) {
        console.error('searchAll:', err);
        return res.status(500).json({ error: 'Error interno del servidor' });
    }
}
