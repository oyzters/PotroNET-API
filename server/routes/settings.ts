import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabase';

const SWITCHES = [
    'notification_email', 'show_likes_to_owner', 'push_enabled', 'push_follows', 'push_messages',
    'push_likes', 'push_comments', 'push_tutoring', 'push_system', 'push_moderation',
];
const CHOICES: Record<string, string[]> = {
    dm_privacy: ['everyone', 'followers', 'friends'],
    theme: ['light', 'dark', 'system'],
};

// GET|PATCH /settings
export async function settingsIndex(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (req.method !== 'GET' && req.method !== 'PATCH') return res.status(405).json({ error: 'Method not allowed' });

    const updates: Record<string, unknown> = {};
    if (req.method === 'PATCH') {
        for (const [key, value] of Object.entries(req.body ?? {})) {
            const valid = SWITCHES.includes(key) ? typeof value === 'boolean' : CHOICES[key]?.includes(value as string);
            if (!valid) return res.status(400).json({ error: `Ajuste inválido: ${key}` });
            updates[key] = value;
        }
        updates.updated_at = new Date().toISOString();
    }

    // La fila se crea con los valores por defecto la primera vez que se pide
    const { data, error } = await supabaseAdmin
        .from('user_settings').upsert({ user_id: user.id, ...updates }, { onConflict: 'user_id' }).select().single();
    if (error) throw error;
    return res.status(200).json({ settings: data });
}
