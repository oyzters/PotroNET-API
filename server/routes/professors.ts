import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { pageInfo, paging, text } from '../lib/http';
import { validateContent } from '../lib/moderation';
import { accentPattern, quoted } from '../lib/search';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID } from '../lib/validate';

const PROFESSOR = 'id, full_name, nickname, department, career_id, avg_rating, total_reviews, career:careers(id, name)';
// Nunca incluye user_id: las reseñas son anónimas
const REVIEW = 'id, teaching_quality, clarity, student_treatment, exam_difficulty, overall_rating, qualities, weaknesses, comment, subject_name, created_at';
const RATINGS = ['teaching_quality', 'clarity', 'student_treatment', 'exam_difficulty'] as const;
const QUALITIES = ['explica claramente', 'domina la materia', 'accesible para dudas', 'clases dinámicas', 'puntual', 'justo al evaluar', 'motiva al estudiante', 'material de apoyo'];
const WEAKNESSES = ['evalúa muy difícil', 'poca disponibilidad', 'mala organización', 'clases aburridas', 'impuntual', 'injusto al calificar', 'no responde dudas', 'material insuficiente'];
const MAX_NICKNAME = 40;

// GET /professors?career_id=&search=&sort=&rated=
export async function professorsList(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const page = paging(req);
    const { career_id, sort = 'rating' } = req.query;
    const search = text(req.query.search).slice(0, 80);

    let query = supabaseAdmin.from('professors').select(PROFESSOR, { count: 'exact' }).eq('is_approved', true);
    if (career_id) {
        if (!isValidUUID(career_id)) return res.status(400).json({ error: 'Carrera inválida' });
        query = query.eq('career_id', career_id);
    }
    if (search) {
        const pattern = quoted(accentPattern(search));
        query = query.or(`full_name.imatch.${pattern},nickname.imatch.${pattern}`);
    }
    if (req.query.rated) query = query.gt('total_reviews', 0);
    // A igual calificación va primero quien tiene más reseñas
    if (sort === 'rating') query = query.order('avg_rating', { ascending: false }).order('total_reviews', { ascending: false });
    else if (sort === 'reviews') query = query.order('total_reviews', { ascending: false });

    const { data, error, count } = await query.order('full_name').order('id').range(page.from, page.to);
    if (error) throw error;
    return res.status(200).json({ professors: data, pagination: pageInfo(page, count) });
}

const top = (values: string[]) => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5);
};

// GET /professors/:id
export async function professorById(req: VercelRequest, res: VercelResponse, id: string) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!isValidUUID(id)) return res.status(400).json({ error: 'Profesor inválido' });

    const [professor, reviews] = await Promise.all([
        supabaseAdmin.from('professors').select(PROFESSOR).eq('id', id).eq('is_approved', true).maybeSingle(),
        supabaseAdmin.from('professor_reviews').select(REVIEW).eq('professor_id', id).order('created_at', { ascending: false }),
    ]);
    if (professor.error) throw professor.error;
    if (reviews.error) throw reviews.error;
    if (!professor.data) return res.status(404).json({ error: 'Profesor no encontrado' });

    return res.status(200).json({
        professor: professor.data, reviews: reviews.data,
        aggregated: {
            topQualities: top(reviews.data.flatMap(r => r.qualities ?? [])),
            topWeaknesses: top(reviews.data.flatMap(r => r.weaknesses ?? [])),
        },
    });
}

// POST /professors/requests — pedir que se agregue a alguien
export async function professorRequests(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { career_id } = req.body ?? {};
    const name = text(req.body?.professor_name);
    const department = text(req.body?.department);
    const reason = text(req.body?.reason);
    const nickname = text(req.body?.nickname);
    if (name.length < 3 || name.length > 120) return res.status(400).json({ error: 'Escribe el nombre completo' });
    if (nickname.length > MAX_NICKNAME) return res.status(400).json({ error: `El apodo acepta hasta ${MAX_NICKNAME} caracteres` });
    if (department.length > 120 || reason.length > 500) return res.status(400).json({ error: 'El departamento acepta hasta 120 caracteres y el comentario hasta 500' });
    if (career_id && !isValidUUID(career_id)) return res.status(400).json({ error: 'Carrera inválida' });
    if (nickname) {
        const moderation = validateContent(nickname);
        if (!moderation.valid) return res.status(400).json({ error: moderation.reason });
    }

    const { data, error } = await supabaseAdmin.from('professor_requests')
        .insert({ requested_by: user.id, professor_name: name, department, career_id: career_id || null, reason, nickname: nickname || null })
        .select('id').single();
    if (error) throw error;
    return res.status(201).json({ request: data });
}

// POST /professors/:id/nickname-suggestions
export async function professorNicknameSuggestions(req: VercelRequest, res: VercelResponse, id: string) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!isValidUUID(id)) return res.status(400).json({ error: 'Profesor inválido' });

    const nickname = text(req.body?.nickname);
    if (!nickname || nickname.length > MAX_NICKNAME) return res.status(400).json({ error: `Escribe un apodo de hasta ${MAX_NICKNAME} caracteres` });
    const moderation = validateContent(nickname);
    if (!moderation.valid) return res.status(400).json({ error: moderation.reason });

    const { error } = await supabaseAdmin.from('professor_nickname_suggestions')
        .insert({ professor_id: id, suggested_by: user.id, nickname });
    if (error?.code === '23505') return res.status(409).json({ error: 'Ya sugeriste este apodo' });
    if (error?.code === '23503') return res.status(404).json({ error: 'Profesor no encontrado' });
    if (error) throw error;
    return res.status(201).json({ message: 'Sugerencia enviada' });
}

// GET|POST|PUT /professors/reviews — la reseña propia
export async function professorReviews(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!['GET', 'POST', 'PUT'].includes(req.method ?? '')) return res.status(405).json({ error: 'Method not allowed' });

    const professorId = req.method === 'GET' ? req.query.professor_id : req.body?.professor_id;
    if (!isValidUUID(professorId)) return res.status(400).json({ error: 'Profesor inválido' });

    if (req.method === 'GET') {
        const { data, error } = await supabaseAdmin.from('professor_reviews').select(REVIEW)
            .eq('professor_id', professorId).eq('user_id', user.id).maybeSingle();
        if (error) throw error;
        return res.status(200).json({ review: data });
    }

    const ratings = RATINGS.map(key => req.body[key]);
    if (ratings.some(r => !Number.isInteger(r) || r < 1 || r > 5)) return res.status(400).json({ error: 'Califica los cuatro puntos, de 1 a 5' });
    const comment = text(req.body.comment);
    if (comment.length > 1000) return res.status(400).json({ error: 'El comentario acepta hasta 1000 caracteres' });
    if (comment) {
        const moderation = validateContent(comment);
        if (!moderation.valid) return res.status(400).json({ error: moderation.reason });
    }
    const only = (values: unknown, allowed: string[]) => Array.isArray(values) ? allowed.filter(v => values.includes(v)) : [];

    const { data, error } = await supabaseAdmin.from('professor_reviews').upsert({
        professor_id: professorId, user_id: user.id,
        ...Object.fromEntries(RATINGS.map((key, i) => [key, ratings[i]])),
        overall_rating: Number((ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(2)),
        qualities: only(req.body.qualities, QUALITIES), weaknesses: only(req.body.weaknesses, WEAKNESSES),
        comment, subject_name: text(req.body.subject_name).slice(0, 120),
    }, { onConflict: 'professor_id,user_id' }).select(REVIEW).single();
    if (error?.code === '23503') return res.status(404).json({ error: 'Profesor no encontrado' });
    if (error) throw error;
    return res.status(req.method === 'POST' ? 201 : 200).json({ review: data });
}
