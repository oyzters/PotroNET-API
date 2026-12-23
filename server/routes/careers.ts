import type { VercelRequest, VercelResponse } from '@vercel/node';
import { supabaseAdmin } from '../lib/supabase';

// GET /careers
export async function listCareers(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const { data, error } = await supabaseAdmin.from('careers').select('*').order('name');
    if (error) throw error;
    return res.status(200).json({ careers: data });
}
