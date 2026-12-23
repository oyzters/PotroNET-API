import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser, requireAdmin } from '../lib/auth';
import { pageInfo, paging, text } from '../lib/http';
import { validateContent } from '../lib/moderation';
import { accentPattern, quoted } from '../lib/search';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID, isWebUrl } from '../lib/validate';

const TYPES = ['pdf', 'resumen', 'presentacion', 'guia', 'examen', 'otro'];
const FIELDS = 'id, title, description, resource_type, file_url, subject_name, professor_name, created_at, uploader:profiles!resources_user_id_fkey!inner(id, full_name, avatar_url), career:careers(id, name)';

// GET|POST /resources
export async function resourcesIndex(req: VercelRequest, res: VercelResponse) {
    if (req.method === 'GET') return resourcesGet(req, res);
    if (req.method === 'POST') return resourcesPost(req, res);
    return res.status(405).json({ error: 'Method not allowed' });
}

async function resourcesGet(req: VercelRequest, res: VercelResponse) {
    const page = paging(req);
    const { career_id, type } = req.query;
    const search = text(req.query.search ?? req.query.subject).slice(0, 80);

    let query = supabaseAdmin.from('resources').select(FIELDS, { count: 'exact' })
        .eq('uploader.is_banned', false)
        .order('created_at', { ascending: false }).range(page.from, page.to);
    if (career_id) {
        if (!isValidUUID(career_id)) return res.status(400).json({ error: 'Carrera inválida' });
        query = query.eq('career_id', career_id);
    }
    if (type) query = query.eq('resource_type', type);
    if (search) {
        const pattern = quoted(accentPattern(search));
        query = query.or(`title.imatch.${pattern},subject_name.imatch.${pattern},professor_name.imatch.${pattern}`);
    }
    const { data, error, count } = await query;
    if (error) throw error;
    return res.status(200).json({ resources: data, pagination: pageInfo(page, count) });
}

async function resourcesPost(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { resource_type, career_id } = req.body ?? {};
    const title = text(req.body?.title);
    const description = text(req.body?.description);
    const url = text(req.body?.file_url);
    const subject = text(req.body?.subject_name);
    const professor = text(req.body?.professor_name);

    if (!title) return res.status(400).json({ error: 'Escribe un título' });
    if (title.length > 120 || subject.length > 120 || professor.length > 120) return res.status(400).json({ error: 'Título, materia y profesor aceptan hasta 120 caracteres' });
    if (description.length > 500) return res.status(400).json({ error: 'La descripción acepta hasta 500 caracteres' });
    if (!TYPES.includes(resource_type)) return res.status(400).json({ error: 'Elige el tipo de recurso' });
    if (!isWebUrl(url) || url.length > 2000) return res.status(400).json({ error: 'Pega un enlace completo, que empiece con https://' });
    if (career_id && !isValidUUID(career_id)) return res.status(400).json({ error: 'Carrera inválida' });
    const moderation = validateContent(`${title} ${description}`.trim());
    if (!moderation.valid) return res.status(400).json({ error: moderation.reason });

    const { data, error } = await supabaseAdmin.from('resources')
        .insert({ user_id: user.id, title, description, resource_type, file_url: url, career_id: career_id || null, subject_name: subject, professor_name: professor })
        .select(FIELDS).single();
    if (error) throw error;
    return res.status(201).json({ resource: data });
}

// DELETE /resources/:id — quien lo compartió o moderación
export async function resourceById(req: VercelRequest, res: VercelResponse, id: string) {
    if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!isValidUUID(id)) return res.status(400).json({ error: 'Recurso inválido' });

    const { data: resource } = await supabaseAdmin.from('resources').select('user_id').eq('id', id).maybeSingle();
    if (!resource) return res.status(404).json({ error: 'Ese recurso ya no existe' });
    if (resource.user_id !== user.id && !requireAdmin(user)) return res.status(403).json({ error: 'Solo puedes borrar lo que tú compartiste' });
    const { error } = await supabaseAdmin.from('resources').delete().eq('id', id);
    if (error) throw error;
    return res.status(200).json({ message: 'Recurso eliminado' });
}
