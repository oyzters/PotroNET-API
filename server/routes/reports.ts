import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { text } from '../lib/http';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const TABLES = new Map([
    ['publication', 'publications'], ['comment', 'publication_comments'], ['user', 'profiles'], ['review', 'professor_reviews'],
]);

// POST /reports
export async function reportsIndex(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { report_type, target_id } = req.body ?? {};
    const reason = text(req.body?.reason).slice(0, 100);
    const description = text(req.body?.description).slice(0, 1000);
    const table = TABLES.get(report_type);
    if (!table || !isValidUUID(target_id)) return res.status(400).json({ error: 'No se reconoce lo que quieres reportar' });
    if (!reason) return res.status(400).json({ error: 'Elige un motivo' });

    const [target, previous] = await Promise.all([
        supabaseAdmin.from(table).select('id').eq('id', target_id).maybeSingle(),
        supabaseAdmin.from('reports').select('id').eq('reporter_id', user.id).eq('report_type', report_type)
            .eq('target_id', target_id).eq('status', 'pending').limit(1),
    ]);
    if (target.error) throw target.error;
    if (previous.error) throw previous.error;
    if (!target.data) return res.status(404).json({ error: 'Eso ya no existe' });
    if (previous.data.length > 0) return res.status(409).json({ error: 'Ya lo reportaste. Lo estamos revisando.' });

    const { error } = await supabaseAdmin.from('reports')
        .insert({ reporter_id: user.id, report_type, target_id, reason, description });
    if (error) throw error;
    return res.status(201).json({ message: 'Reporte enviado' });
}
