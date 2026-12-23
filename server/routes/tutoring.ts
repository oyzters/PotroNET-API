import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser, requireAdmin } from '../lib/auth';
import { pageInfo, paging, text } from '../lib/http';
import { validateContent } from '../lib/moderation';
import { getName, notify } from '../lib/notify';
import { accentPattern } from '../lib/search';
import { supabaseAdmin } from '../lib/supabase';
import { isValidUUID, today } from '../lib/validate';

const OFFER = 'id, subject_name, description, schedule, max_students, created_at, tutor:profiles!tutoring_offers_tutor_id_fkey!inner(id, full_name, avatar_url, reputation, career:careers(id, name))';
const SESSION = 'id, session_date, time_start, time_end, status, location, notes, created_at, student:profiles!tutoring_sessions_student_id_fkey(id, full_name, avatar_url), tutor:profiles!tutoring_sessions_tutor_id_fkey(id, full_name, avatar_url), offer:tutoring_offers!tutoring_sessions_offer_id_fkey(id, subject_name)';
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SESSIONS_URL = '/tutoring?tab=sessions';

/** De qué estado se puede pasar a cuál. */
const NEXT: Record<string, string[]> = { pending: ['confirmed', 'cancelled'], confirmed: ['completed', 'cancelled'] };
const VERBS: Record<string, string> = { confirmed: 'confirmó', completed: 'dio por terminada', cancelled: 'canceló' };

const dayName = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

// GET|POST /tutoring
export async function tutoringIndex(req: VercelRequest, res: VercelResponse) {
    if (req.method === 'GET') return tutoringGet(req, res);
    if (req.method === 'POST') return tutoringPost(req, res);
    return res.status(405).json({ error: 'Method not allowed' });
}

async function tutoringGet(req: VercelRequest, res: VercelResponse) {
    const page = paging(req);
    const search = text(req.query.subject).slice(0, 80);
    let query = supabaseAdmin.from('tutoring_offers').select(OFFER, { count: 'exact' })
        .eq('is_active', true).eq('tutor.is_banned', false)
        .order('created_at', { ascending: false }).range(page.from, page.to);
    if (search) query = query.filter('subject_name', 'imatch', accentPattern(search));
    const { data, error, count } = await query;
    if (error) throw error;
    return res.status(200).json({ offers: data, pagination: pageInfo(page, count) });
}

async function tutoringPost(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const subject = text(req.body?.subject_name);
    const description = text(req.body?.description);
    const schedule = text(req.body?.schedule);
    const students = Number(req.body?.max_students ?? 5);
    if (!subject || subject.length > 120) return res.status(400).json({ error: 'Escribe la materia, hasta 120 caracteres' });
    if (description.length > 500) return res.status(400).json({ error: 'La descripción acepta hasta 500 caracteres' });
    if (schedule.length > 120) return res.status(400).json({ error: 'El horario acepta hasta 120 caracteres' });
    if (!Number.isInteger(students) || students < 1 || students > 30) return res.status(400).json({ error: 'El cupo va de 1 a 30 personas' });
    const moderation = validateContent(`${subject} ${description}`.trim());
    if (!moderation.valid) return res.status(400).json({ error: moderation.reason });

    const { data, error } = await supabaseAdmin.from('tutoring_offers')
        .insert({ tutor_id: user.id, subject_name: subject, description, schedule, max_students: students })
        .select(OFFER).single();
    if (error) throw error;
    return res.status(201).json({ offer: data });
}

// DELETE /tutoring/:id — la oferta deja de mostrarse; las sesiones ya agendadas siguen
export async function tutoringOfferById(req: VercelRequest, res: VercelResponse, id: string) {
    if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!isValidUUID(id)) return res.status(400).json({ error: 'Tutoría inválida' });

    const { data: offer } = await supabaseAdmin.from('tutoring_offers').select('tutor_id').eq('id', id).maybeSingle();
    if (!offer) return res.status(404).json({ error: 'Esa tutoría ya no existe' });
    if (offer.tutor_id !== user.id && !requireAdmin(user)) return res.status(403).json({ error: 'Solo puedes quitar tus propias tutorías' });
    const { error } = await supabaseAdmin.from('tutoring_offers').update({ is_active: false }).eq('id', id);
    if (error) throw error;
    return res.status(200).json({ message: 'Tutoría retirada' });
}

// GET|POST /tutoring/sessions
export async function tutoringSessions(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    if (req.method === 'GET') {
        const { data, error } = await supabaseAdmin.from('tutoring_sessions').select(SESSION)
            .or(`student_id.eq.${user.id},tutor_id.eq.${user.id}`)
            .order('session_date', { ascending: false }).order('time_start', { ascending: false }).limit(100);
        if (error) throw error;
        return res.status(200).json({ sessions: data });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { offer_id, session_date: date, time_start: start, time_end: end } = req.body ?? {};
    const location = text(req.body?.location);
    const notes = text(req.body?.notes);
    if (!isValidUUID(offer_id)) return res.status(400).json({ error: 'Tutoría inválida' });
    if (typeof date !== 'string' || !DATE.test(date) || Number.isNaN(Date.parse(date))) return res.status(400).json({ error: 'Elige el día' });
    if (date < today()) return res.status(400).json({ error: 'Elige un día que no haya pasado' });
    if (!TIME.test(String(start)) || !TIME.test(String(end))) return res.status(400).json({ error: 'Elige la hora de inicio y de fin' });
    if (end <= start) return res.status(400).json({ error: 'La hora de fin debe ser después de la de inicio' });
    if (location.length > 120 || notes.length > 500) return res.status(400).json({ error: 'El lugar acepta hasta 120 caracteres y la nota hasta 500' });

    const { data: offer } = await supabaseAdmin.from('tutoring_offers')
        .select('id, tutor_id, subject_name').eq('id', offer_id).eq('is_active', true).maybeSingle();
    if (!offer) return res.status(404).json({ error: 'Esa tutoría ya no está disponible' });
    if (offer.tutor_id === user.id) return res.status(400).json({ error: 'No puedes pedir tu propia tutoría' });

    const { data: repeated, error: repeatedError } = await supabaseAdmin.from('tutoring_sessions').select('id')
        .eq('offer_id', offer_id).eq('student_id', user.id).eq('session_date', date).in('status', ['pending', 'confirmed']).limit(1);
    if (repeatedError) throw repeatedError;
    if (repeated.length > 0) return res.status(409).json({ error: 'Ya pediste esta tutoría para ese día' });

    const { data, error } = await supabaseAdmin.from('tutoring_sessions')
        .insert({ offer_id, student_id: user.id, tutor_id: offer.tutor_id, session_date: date, time_start: start, time_end: end, location, notes })
        .select(SESSION).single();
    if (error) throw error;

    notify({
        userId: offer.tutor_id, actorId: user.id, type: 'tutoring', referenceId: data.id, url: SESSIONS_URL,
        title: `${await getName(user.id)} pidió una tutoría de ${offer.subject_name}`, body: `${dayName(date)}, de ${start} a ${end}`,
    });
    return res.status(201).json({ session: data });
}

// PATCH /tutoring/sessions/:id
export async function tutoringSessionById(req: VercelRequest, res: VercelResponse, id: string) {
    if (req.method !== 'PATCH') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!isValidUUID(id)) return res.status(400).json({ error: 'Sesión inválida' });

    const status = String(req.body?.status);
    const { data: session } = await supabaseAdmin.from('tutoring_sessions')
        .select('student_id, tutor_id, status, session_date').eq('id', id).maybeSingle();
    if (!session || (user.id !== session.tutor_id && user.id !== session.student_id)) return res.status(404).json({ error: 'Sesión no encontrada' });
    if (!NEXT[session.status]?.includes(status)) return res.status(409).json({ error: 'La sesión ya cambió. Vuelve a cargar la página.' });
    if (status !== 'cancelled' && user.id !== session.tutor_id) return res.status(403).json({ error: 'Solo quien da la tutoría puede hacer eso' });
    if (status === 'completed' && session.session_date > today()) return res.status(400).json({ error: 'Esa sesión todavía no ocurre' });

    const { data, error } = await supabaseAdmin.from('tutoring_sessions')
        .update({ status, updated_at: new Date().toISOString() })
        .eq('id', id).eq('status', session.status).select(SESSION).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'La sesión ya cambió. Vuelve a cargar la página.' });

    notify({
        userId: user.id === session.tutor_id ? session.student_id : session.tutor_id,
        actorId: user.id, type: 'tutoring', referenceId: id, url: SESSIONS_URL,
        title: `${await getName(user.id)} ${VERBS[status]} la tutoría`, body: dayName(session.session_date),
    });
    return res.status(200).json({ session: data });
}
