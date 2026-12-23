import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser, requireAdmin, requireSudo } from '../lib/auth';
import { logAction } from '../lib/audit';
import { pageInfo, paging, serverError, text } from '../lib/http';
import { deleteFiles } from '../lib/r2';
import { accentPattern, quoted } from '../lib/search';
import { isValidUUID } from '../lib/validate';
import { OPEN_REPORTS } from './moderation.routes';
import { supabaseAdmin } from '../lib/supabase';
import { background } from '../lib/background';
import { sendOptionalEmail } from '../lib/notify';
import { notificationTemplate } from '../lib/email-templates';
import { sendPushToMany } from '../lib/push';

const ROLES = ['user', 'admin', 'sudo'];
const MEDIA_KEY = /^(posts|stories)\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+$/;

// GET /admin/stats
export async function adminStats(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    try {
        const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

        const [
            usersResult, pubsResult, careersResult, professorsResult,
            tutoringResult, resourcesResult, pendingReportsResult,
            commentsResult, messagesResult, subjectsResult, professorReqResult, nicknamesResult,
        ] = await Promise.all([
            supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('publications').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('careers').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('professors').select('*', { count: 'exact', head: true }).eq('is_approved', true),
            supabaseAdmin.from('tutoring_offers').select('*', { count: 'exact', head: true }).eq('is_active', true),
            supabaseAdmin.from('resources').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('reports').select('*', { count: 'exact', head: true }).in('status', OPEN_REPORTS),
            supabaseAdmin.from('publication_comments').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('messages').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('career_subjects').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('professor_requests').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
            supabaseAdmin.from('professor_nickname_suggestions').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
        ]);

        const [
            usersByRole, bannedUsers, recentUsers, activeWarningsResult,
            recentPubs, recentComments, recentMessages,
        ] = await Promise.all([
            Promise.all(ROLES.map(role => supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }).eq('role', role))),
            supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }).eq('is_banned', true),
            supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }).gte('created_at', weekAgo),
            supabaseAdmin.from('user_warnings').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('publications').select('*', { count: 'exact', head: true }).gte('created_at', weekAgo),
            supabaseAdmin.from('publication_comments').select('*', { count: 'exact', head: true }).gte('created_at', weekAgo),
            supabaseAdmin.from('messages').select('*', { count: 'exact', head: true }).gte('created_at', weekAgo),
        ]);

        const roleCounts = Object.fromEntries(ROLES.map((role, i) => [role, usersByRole[i].count || 0]));

        return res.status(200).json({
            stats: {
                // Totales
                totalUsers: usersResult.count || 0,
                totalPublications: pubsResult.count || 0,
                totalCareers: careersResult.count || 0,
                totalProfessors: professorsResult.count || 0,
                totalTutoring: tutoringResult.count || 0,
                totalResources: resourcesResult.count || 0,
                totalComments: commentsResult.count || 0,
                totalMessages: messagesResult.count || 0,
                totalSubjects: subjectsResult.count || 0,

                // Moderación / alertas
                pendingReports: pendingReportsResult.count || 0,
                pendingProfessorRequests: professorReqResult.count || 0,
                pendingNicknames: nicknamesResult.count || 0,
                bannedUsers: bannedUsers.count || 0,
                activeWarnings: activeWarningsResult.count || 0,

                // Última semana (engagement)
                newUsersThisWeek: recentUsers.count || 0,
                newPublicationsThisWeek: recentPubs.count || 0,
                newCommentsThisWeek: recentComments.count || 0,
                newMessagesThisWeek: recentMessages.count || 0,

                // Distribución
                usersByRole: roleCounts,
            },
        });
    } catch (err) { return serverError(res, err); }
}

// GET|PATCH /admin/users
export async function adminUsers(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        try {
            const { page, limit, from: offset } = paging(req, 20);
            const search = text(req.query.search).slice(0, 80);

            let query = supabaseAdmin.from('profiles').select(`*, career:careers(id, name), warnings:user_warnings!user_id(count)`, { count: 'exact' })
                .order('created_at', { ascending: false }).range(offset, offset + limit - 1);
            if (search) query = query.or(`full_name.imatch.${quoted(accentPattern(search))},email.imatch.${quoted(accentPattern(search))}`);

            const { data, error, count } = await query;
            if (error) throw error;
            return res.status(200).json({
                users: data, pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
            });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { user_id, role, is_banned } = req.body;
        if (!user_id) return res.status(400).json({ error: 'Falta la cuenta' });
        if (user!.role !== 'sudo' && (role !== undefined || is_banned !== undefined))
            return res.status(403).json({ error: 'Solo sudo puede cambiar roles y banear usuarios' });

        const updates: Record<string, unknown> = {};
        if (role !== undefined) {
            if (!ROLES.includes(role)) return res.status(400).json({ error: 'Rol inválido' });
            updates.role = role;
        }
        if (is_banned !== undefined) updates.is_banned = is_banned === true;
        if (user_id === user!.id) return res.status(400).json({ error: 'No puedes cambiar tu propio rol ni suspenderte' });
        if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No hay datos para actualizar' });

        try {
            const { data, error } = await supabaseAdmin.from('profiles').update(updates).eq('id', user_id).select(`*, career:careers(id, name)`).single();
            if (error) throw error;
            if (is_banned !== undefined) {
                // Cierra también el inicio de sesión y la renovación del token
                const { error: banError } = await supabaseAdmin.auth.admin.updateUserById(user_id, { ban_duration: is_banned ? '876000h' : 'none' });
                if (banError) console.error('adminUsers ban:', banError);
            }
            if (role !== undefined) await logAction({ moderatorId: user!.id, action: 'role_change', targetUserId: user_id, meta: { new_role: role } });
            if (is_banned !== undefined) await logAction({ moderatorId: user!.id, action: is_banned ? 'ban_user' : 'unban_user', targetUserId: user_id });
            return res.status(200).json({ user: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'DELETE') {
        if (!requireSudo(user)) return res.status(403).json({ error: 'Solo sudo puede eliminar usuarios' });
        const target_id = (req.query.user_id as string | undefined) || (req.body?.user_id as string | undefined);
        if (!target_id) return res.status(400).json({ error: 'Falta la cuenta' });
        if (target_id === user!.id) return res.status(400).json({ error: 'No puedes eliminarte a ti mismo' });

        try {
            const { data: target } = await supabaseAdmin.from('profiles').select('full_name').eq('id', target_id).maybeSingle();
            if (!target) return res.status(404).json({ error: 'Esa cuenta ya no existe' });
            const files = await filesOf(target_id);
            // Su perfil y su contenido se borran en cascada
            const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(target_id);
            if (authError) throw authError;
            await Promise.all([
                deleteFiles(files),
                logAction({ moderatorId: user!.id, action: 'delete_user', targetContentId: target_id, meta: { full_name: target.full_name } }),
            ]);
            return res.status(200).json({ success: true });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

// GET /admin/publications
export async function adminPublications(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        try {
            const { page, limit, from: offset } = paging(req, 20);
            const search = text(req.query.search).slice(0, 80);

            let query = supabaseAdmin.from('publications')
                .select(`*, author:profiles!publications_user_id_fkey(id, full_name, avatar_url, email)`, { count: 'exact' })
                .order('created_at', { ascending: false }).range(offset, offset + limit - 1);
            if (search) query = query.filter('content', 'imatch', accentPattern(search));

            const { data, error, count } = await query;
            if (error) throw error;

            // Separate query for report counts (reports.target_id is TEXT, no FK, so join can't be inlined)
            const ids = (data || []).map(p => p.id);
            let reportCounts: Record<string, number> = {};
            if (ids.length > 0) {
                const { data: reps } = await supabaseAdmin
                    .from('reports')
                    .select('target_id')
                    .eq('report_type', 'publication')
                    .in('status', OPEN_REPORTS)
                    .in('target_id', ids);
                reportCounts = (reps || []).reduce<Record<string, number>>((acc, r) => {
                    acc[r.target_id] = (acc[r.target_id] || 0) + 1;
                    return acc;
                }, {});
            }

            const publications = (data || []).map(p => ({
                ...p,
                reports: [{ count: reportCounts[p.id] || 0 }],
            }));

            return res.status(200).json({
                publications, pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
            });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

// GET|PATCH /admin/professor-requests
export async function adminProfessorRequests(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireSudo(user)) return res.status(403).json({ error: 'Se requieren permisos de super administrador' });

    if (req.method === 'GET') {
        try {
            const status = req.query.status as string || 'pending';
            const { page, limit, from: offset } = paging(req, 20);

            const { data, error, count } = await supabaseAdmin.from('professor_requests')
                .select(`*, requester:profiles!professor_requests_requested_by_fkey(id, full_name, email), career:careers(id, name)`, { count: 'exact' })
                .eq('status', status).order('created_at', { ascending: false }).range(offset, offset + limit - 1);
            if (error) throw error;
            return res.status(200).json({
                requests: data, pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
            });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { request_id, status, ...form } = req.body ?? {};
        if (!request_id || !status) return res.status(400).json({ error: 'Faltan datos de la solicitud' });
        if (!['approved', 'rejected'].includes(status))
            return res.status(400).json({ error: 'Estado inválido' });
        // Quien aprueba revisa y corrige los datos antes del alta
        const professor = status === 'approved' ? professorValues(form) : null;
        if (professor?.error) return res.status(400).json({ error: professor.error });

        try {
            const { data: request, error } = await supabaseAdmin.from('professor_requests')
                .update({ status, reviewed_by: user!.id }).eq('id', request_id).eq('status', 'pending').select().maybeSingle();
            if (error) throw error;
            if (!request) return res.status(409).json({ error: 'Esa solicitud ya se atendió' });

            if (status === 'approved') {
                const { error: insertError } = await supabaseAdmin.from('professors').insert(professor!.values);
                if (insertError) {
                    // Sin profesor no hay aprobación: la solicitud vuelve a quedar pendiente
                    await supabaseAdmin.from('professor_requests').update({ status: 'pending', reviewed_by: null }).eq('id', request_id);
                    throw insertError;
                }
            }
            return res.status(200).json({ request });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

/** Todas las cuentas activas; la base entrega como máximo mil por consulta. */
async function activeUserIds(careerId?: string): Promise<string[]> {
    const STEP = 1000;
    const ids: string[] = [];
    for (let from = 0; ; from += STEP) {
        let query = supabaseAdmin.from('profiles').select('id').eq('is_banned', false).order('id').range(from, from + STEP - 1);
        if (careerId) query = query.eq('career_id', careerId);
        const { data, error } = await query;
        if (error) throw error;
        ids.push(...data.map(p => p.id));
        if (data.length < STEP) return ids;
    }
}

/** Fotos y videos de una cuenta, para borrarlos con ella. */
async function filesOf(userId: string): Promise<string[]> {
    const [publications, stories] = await Promise.all([
        supabaseAdmin.from('publications').select('media').eq('user_id', userId),
        supabaseAdmin.from('stories').select('media_key').eq('user_id', userId),
    ]);
    if (publications.error) throw publications.error;
    if (stories.error) throw stories.error;
    return [
        ...publications.data.flatMap(p => (Array.isArray(p.media) ? p.media : []).map((m: { key?: string }) => m.key)),
        ...stories.data.map(s => s.media_key),
    ].filter((key): key is string => typeof key === 'string' && MEDIA_KEY.test(key));
}

async function sendNotificationEmails(userIds: string[], message: string) {
    const CHUNK = 50;
    for (let i = 0; i < userIds.length; i += CHUNK) {
        await Promise.all(userIds.slice(i, i + CHUNK).map(id => sendOptionalEmail(id, 'Aviso de PotroNET', notificationTemplate(message, ''))));
    }
}

function subjectValues({ name, semester, credits }: Record<string, unknown>) {
    const values = { name: text(name), semester: Number(semester), credits: Number(credits) || 0 };
    if (!values.name || values.name.length > 120) return { values, error: 'Escribe el nombre de la materia, hasta 120 caracteres' };
    if (!Number.isInteger(values.semester) || values.semester < 1 || values.semester > 12) return { values, error: 'El semestre va del 1 al 12' };
    if (!Number.isInteger(values.credits) || values.credits < 0 || values.credits > 30) return { values, error: 'Los créditos van del 0 al 30' };
    return { values };
}

// GET|POST|PATCH|DELETE /admin/subjects
export async function adminSubjects(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        const career_id = req.query.career_id as string;
        if (!career_id) return res.status(400).json({ error: 'Elige una carrera' });
        try {
            const { data, error } = await supabaseAdmin.from('career_subjects').select('*')
                .eq('career_id', career_id).order('semester').order('name');
            if (error) throw error;
            return res.status(200).json({ subjects: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'POST') {
        const { values, error: invalid } = subjectValues(req.body ?? {});
        if (invalid) return res.status(400).json({ error: invalid });
        if (!isValidUUID(req.body.career_id)) return res.status(400).json({ error: 'Elige una carrera' });
        const { data, error } = await supabaseAdmin.from('career_subjects').insert({ career_id: req.body.career_id, ...values }).select().single();
        if (error) throw error;
        return res.status(201).json({ subject: data });
    }

    if (req.method === 'PATCH') {
        const { values, error: invalid } = subjectValues(req.body ?? {});
        if (invalid) return res.status(400).json({ error: invalid });
        if (!isValidUUID(req.body.id)) return res.status(400).json({ error: 'Falta la materia' });
        const { data, error } = await supabaseAdmin.from('career_subjects').update(values).eq('id', req.body.id).select().maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Esa materia ya no existe' });
        return res.status(200).json({ subject: data });
    }

    if (req.method === 'DELETE') {
        const id = req.query.id as string;
        if (!isValidUUID(id)) return res.status(400).json({ error: 'Falta la materia' });
        try {
            const { error } = await supabaseAdmin.from('career_subjects').delete().eq('id', id);
            if (error) throw error;
            return res.status(200).json({ success: true });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

function professorValues({ full_name, email, department, career_id, is_approved, nickname }: Record<string, unknown>) {
    const values = {
        full_name: text(full_name), email: text(email) || null, department: text(department) || null,
        career_id: career_id || null, is_approved: is_approved !== false, nickname: text(nickname) || null,
    };
    if (!values.full_name || values.full_name.length > 120) return { values, error: 'Escribe el nombre del profesor, hasta 120 caracteres' };
    if ((values.nickname?.length ?? 0) > 40) return { values, error: 'El apodo va hasta 40 caracteres' };
    if ((values.department?.length ?? 0) > 120) return { values, error: 'El departamento va hasta 120 caracteres' };
    if (values.email && !/^\S+@\S+\.\S+$/.test(values.email)) return { values, error: 'Ese correo no es válido' };
    if (values.career_id && !isValidUUID(values.career_id)) return { values, error: 'Carrera inválida' };
    return { values };
}

// GET|POST|PATCH|DELETE /admin/professors
export async function adminProfessors(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        try {
            const { page, limit, from: offset } = paging(req, 30);
            const search = text(req.query.search).slice(0, 80);

            let query = supabaseAdmin.from('professors')
                .select(`*, career:careers(id, name)`, { count: 'exact' })
                .order('full_name').range(offset, offset + limit - 1);
            if (search) query = query.or(`full_name.imatch.${quoted(accentPattern(search))},nickname.imatch.${quoted(accentPattern(search))}`);

            const { data, error, count } = await query;
            if (error) throw error;
            return res.status(200).json({
                professors: data,
                pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
            });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'POST') {
        const { values, error: invalid } = professorValues(req.body ?? {});
        if (invalid) return res.status(400).json({ error: invalid });
        const { data, error } = await supabaseAdmin.from('professors').insert(values).select(`*, career:careers(id, name)`).single();
        if (error) throw error;
        return res.status(201).json({ professor: data });
    }

    if (req.method === 'PATCH') {
        const { values, error: invalid } = professorValues(req.body ?? {});
        if (invalid) return res.status(400).json({ error: invalid });
        if (!isValidUUID(req.body.id)) return res.status(400).json({ error: 'Falta el profesor' });
        const { data, error } = await supabaseAdmin.from('professors').update(values).eq('id', req.body.id).select(`*, career:careers(id, name)`).maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Ese profesor ya no existe' });
        return res.status(200).json({ professor: data });
    }

    if (req.method === 'DELETE') {
        const id = (req.query.id as string | undefined) || (req.body?.id as string | undefined);
        if (!isValidUUID(id)) return res.status(400).json({ error: 'Falta el profesor' });
        try {
            const { error } = await supabaseAdmin.from('professors').delete().eq('id', id);
            if (error) throw error;
            return res.status(200).json({ success: true });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

// GET|POST /admin/notifications
export async function adminNotifications(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (user.role !== 'sudo') return res.status(403).json({ error: 'Acceso denegado. Solo sudo puede enviar notificaciones globales.' });

    if (req.method === 'GET') {
        const { data, error } = await supabaseAdmin.from('moderation_actions')
            .select('id, reason, meta, created_at, moderator:profiles!moderation_actions_moderator_id_fkey(id, full_name)')
            .eq('action_type', 'send_notice').order('created_at', { ascending: false }).limit(30);
        if (error) throw error;
        return res.status(200).json({ notices: data });
    }

    if (req.method === 'POST') {
        const { message, target_type, career_id, user_id, user_email } = req.body;
        if (!text(message) || text(message).length > 500) return res.status(400).json({ error: 'Escribe el aviso, hasta 500 caracteres' });
        if (!['global', 'career', 'user'].includes(target_type))
            return res.status(400).json({ error: 'Elige a quién le llega' });

        try {
            let userIds: string[] = [];

            if (target_type === 'user') {
                let resolvedId = user_id as string | undefined;
                if (!resolvedId && user_email) {
                    const { data: profile } = await supabaseAdmin
                        .from('profiles').select('id').eq('email', String(user_email).toLowerCase()).maybeSingle();
                    if (!profile) return res.status(404).json({ error: 'No hay ninguna cuenta con ese correo' });
                    resolvedId = profile.id;
                }
                if (!resolvedId) return res.status(400).json({ error: 'Escribe el correo de la persona' });
                userIds = [resolvedId];
            } else if (target_type === 'career') {
                if (!career_id) return res.status(400).json({ error: 'Elige una carrera' });
                userIds = await activeUserIds(career_id);
            } else {
                userIds = await activeUserIds();
            }

            if (userIds.length === 0) return res.status(200).json({ sent: 0, message: 'No hay nadie a quien enviarlo' });

            const notifications = userIds.map(uid => ({
                user_id: uid, type: 'system', title: message.trim(), body: '', content: message.trim(), is_read: false,
            }));

            const CHUNK = 500;
            for (let i = 0; i < notifications.length; i += CHUNK) {
                const { error } = await supabaseAdmin.from('notifications').insert(notifications.slice(i, i + CHUNK));
                if (error) throw error;
            }

            await logAction({
                moderatorId: user.id, action: 'send_notice', reason: text(message),
                targetUserId: target_type === 'user' ? userIds[0] : undefined,
                meta: { target: target_type, career_id: target_type === 'career' ? career_id : undefined, sent: userIds.length },
            });

            // Enviar emails en background
            background(sendNotificationEmails(userIds, message.trim()));

            // Enviar push en background
            background(sendPushToMany(userIds, 'system', {
                title: 'PotroNET',
                body: message.trim(),
                url: '/notifications',
            }));

            return res.status(201).json({ sent: userIds.length });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

// GET|PATCH /admin/nickname-suggestions
// GET: sugerencias paginadas (?status=, por defecto pending)
// PATCH: { id, action: 'approve'|'reject' }. Al aprobar, el apodo pasa al profesor.
export async function adminNicknameSuggestions(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        const status = (req.query.status as string) || 'pending';
        const page = paging(req);
        try {
            const { data, error, count } = await supabaseAdmin.from('professor_nickname_suggestions')
                .select('id, professor_id, nickname, status, created_at, professor:professors(id, full_name, nickname), suggester:profiles!suggested_by(id, full_name)', { count: 'exact' })
                .eq('status', status).order('created_at', { ascending: false }).range(page.from, page.to);
            if (error) throw error;
            return res.status(200).json({ suggestions: data, pagination: pageInfo(page, count) });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { id, action } = req.body as { id?: string; action?: 'approve' | 'reject' };
        if (!id || !action) return res.status(400).json({ error: 'Faltan datos de la sugerencia' });
        if (action !== 'approve' && action !== 'reject') return res.status(400).json({ error: 'Acción inválida' });

        try {
            const { data: sugg, error: fetchErr } = await supabaseAdmin.from('professor_nickname_suggestions')
                .select('id, professor_id, nickname, status').eq('id', id).single();
            if (fetchErr || !sugg) return res.status(404).json({ error: 'Sugerencia no encontrada' });
            if (sugg.status !== 'pending') return res.status(400).json({ error: 'La sugerencia ya fue revisada' });

            const newStatus = action === 'approve' ? 'approved' : 'rejected';
            const { error: updErr } = await supabaseAdmin.from('professor_nickname_suggestions')
                .update({ status: newStatus, reviewed_by: user!.id, reviewed_at: new Date().toISOString() })
                .eq('id', id);
            if (updErr) throw updErr;

            if (action === 'approve') {
                const { error: profErr } = await supabaseAdmin.from('professors')
                    .update({ nickname: sugg.nickname }).eq('id', sugg.professor_id);
                if (profErr) throw profErr;
            }

            return res.status(200).json({ success: true, status: newStatus });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}
