import type { VercelRequest, VercelResponse } from '@vercel/node';
import { pageInfo, paging } from '../lib/http';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

// GET /rankings?career_id=
export async function rankingsIndex(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const careerId = req.query.career_id;
    const page = paging(req);

    let query = supabaseAdmin.from('user_rankings').select('*', { count: 'exact' })
        .order('popularity_score', { ascending: false }).order('full_name').order('id')
        .range(page.from, page.to);
    if (careerId && careerId !== 'all') {
        if (!isValidUUID(careerId)) return res.status(400).json({ error: 'Carrera inválida' });
        query = query.eq('career_id', careerId);
    }
    const { data, error, count } = await query;
    if (error) throw error;
    return res.status(200).json({ rankings: data, pagination: pageInfo(page, count) });
}
