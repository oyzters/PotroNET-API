import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser, requireAdmin, requireSudo } from '../lib/auth';
import { logAction } from '../lib/audit';
import { paging, serverError, text } from '../lib/http';
import { deleteFiles } from '../lib/r2';
import { withTargets } from '../lib/reports';
import { accentPattern, quoted } from '../lib/search';
import { isValidUUID } from '../lib/validate';
import { removePublication } from './moderation.routes';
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
            commentsResult, messagesResult, subjectsResult, professorReqResult,
        ] = await Promise.all([
            supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('publications').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('careers').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('professors').select('*', { count: 'exact', head: true }).eq('is_approved', true),
            supabaseAdmin.from('tutoring_offers').select('*', { count: 'exact', head: true }).eq('is_active', true),
            supabaseAdmin.from('resources').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('reports').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
            supabaseAdmin.from('publication_comments').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('messages').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('career_subjects').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('professor_requests').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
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

// GET|PATCH /admin/reports
export async function adminReports(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        try {
            const { page, limit, from: offset } = paging(req, 20);
            const status = req.query.status as string;

            let query = supabaseAdmin.from('reports')
                .select(`*, reporter:profiles!reports_reporter_id_fkey(id, full_name, email)`, { count: 'exact' })
                .order('created_at', { ascending: false }).range(offset, offset + limit - 1);
            if (status) query = query.eq('status', status);

            const { data, error, count } = await query;
            if (error) throw error;
            return res.status(200).json({
                reports: await withTargets(data), pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
            });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { report_id, status, resolution_note, resolved_content_deleted } = req.body;
        if (!report_id || !status) return res.status(400).json({ error: 'Faltan datos del reporte' });
        const validStatuses = ['reviewed', 'resolved', 'dismissed'];
        if (!validStatuses.includes(status))
            return res.status(400).json({ error: 'Estado inválido' });

        const updates: any = { status, reviewed_by: user!.id, resolved_at: new Date().toISOString() };
        if (resolution_note !== undefined) updates.resolution_note = resolution_note;
        if (resolved_content_deleted !== undefined) updates.resolved_content_deleted = resolved_content_deleted;

        try {
            const { data, error } = await supabaseAdmin.from('reports')
                .update(updates).eq('id', report_id)
                .select(`*, reporter:profiles!reports_reporter_id_fkey(id, full_name, email)`).single();
            if (error) throw error;
            await logAction({ moderatorId: user!.id, action: status === 'dismissed' ? 'dismiss_report' : 'resolve_report', targetContentId: report_id, reason: resolution_note });
            return res.status(200).json({ report: data });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

// GET|DELETE /admin/publications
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

    if (req.method === 'DELETE') {
        const { publication_id } = req.body;
        if (!isValidUUID(publication_id)) return res.status(400).json({ error: 'Publicación inválida' });
        try {
            if (!await removePublication(user!.id, publication_id, 'otro', text(req.body.reason).slice(0, 500))) return res.status(404).json({ error: 'Publicación no encontrada' });
            return res.status(200).json({ message: 'Publicación eliminada' });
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
        const { request_id, status, professor_name, department, career_id, nickname } = req.body;
        if (!request_id || !status) return res.status(400).json({ error: 'Faltan datos de la solicitud' });
        if (!['approved', 'rejected'].includes(status))
            return res.status(400).json({ error: 'Estado inválido' });

        try {
            const { data: request, error } = await supabaseAdmin.from('professor_requests')
                .update({ status, reviewed_by: user!.id }).eq('id', request_id).eq('status', 'pending').select().maybeSingle();
            if (error) throw error;
            if (!request) return res.status(409).json({ error: 'Esa solicitud ya se atendió' });

            if (status === 'approved') {
                const resolvedNickname = nickname !== undefined ? (nickname ? String(nickname).trim() : null) : (request.nickname || null);
                const { error: insertError } = await supabaseAdmin.from('professors').insert({
                    full_name: professor_name || request.professor_name,
                    department: department || request.department,
                    career_id: career_id || request.career_id,
                    nickname: resolvedNickname,
                    is_approved: true,
                });
                if (insertError) throw insertError;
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
        const { career_id, name, semester, credits } = req.body;
        if (!career_id || !name || !semester) return res.status(400).json({ error: 'career_id, name y semester son requeridos' });
        try {
            const { data, error } = await supabaseAdmin.from('career_subjects')
                .insert({ career_id, name: name.trim(), semester: Number(semester), credits: Number(credits) || 0 })
                .select().single();
            if (error) throw error;
            return res.status(201).json({ subject: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { id, name, semester, credits } = req.body;
        if (!id) return res.status(400).json({ error: 'Falta la materia' });
        const updates: Record<string, unknown> = {};
        if (name !== undefined) updates.name = name.trim();
        if (semester !== undefined) updates.semester = Number(semester);
        if (credits !== undefined) updates.credits = Number(credits);
        if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No hay datos para actualizar' });
        try {
            const { data, error } = await supabaseAdmin.from('career_subjects').update(updates).eq('id', id).select().single();
            if (error) throw error;
            return res.status(200).json({ subject: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'DELETE') {
        const id = req.query.id as string;
        if (!id) return res.status(400).json({ error: 'Falta la materia' });
        try {
            const { error } = await supabaseAdmin.from('career_subjects').delete().eq('id', id);
            if (error) throw error;
            return res.status(200).json({ success: true });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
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
            if (search) query = query.filter('full_name', 'imatch', accentPattern(search));

            const { data, error, count } = await query;
            if (error) throw error;
            return res.status(200).json({
                professors: data,
                pagination: { page, limit, total: count, totalPages: Math.ceil((count || 0) / limit) },
            });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'POST') {
        const { full_name, email, department, career_id, is_approved, nickname } = req.body;
        if (!full_name?.trim()) return res.status(400).json({ error: 'full_name es requerido' });
        try {
            const { data, error } = await supabaseAdmin.from('professors').insert({
                full_name: full_name.trim(),
                email: email?.trim() || null,
                department: department?.trim() || null,
                career_id: career_id || null,
                is_approved: is_approved !== undefined ? !!is_approved : true,
                nickname: nickname?.trim() || null,
            }).select(`*, career:careers(id, name)`).single();
            if (error) throw error;
            return res.status(201).json({ professor: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { id, full_name, email, department, career_id, is_approved, nickname } = req.body;
        if (!id) return res.status(400).json({ error: 'id es requerido' });
        const updates: Record<string, unknown> = {};
        if (full_name !== undefined) updates.full_name = String(full_name).trim();
        if (email !== undefined) updates.email = email ? String(email).trim() : null;
        if (department !== undefined) updates.department = department ? String(department).trim() : null;
        if (career_id !== undefined) updates.career_id = career_id || null;
        if (is_approved !== undefined) updates.is_approved = !!is_approved;
        if (nickname !== undefined) updates.nickname = nickname ? String(nickname).trim() : null;
        if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No hay datos para actualizar' });
        try {
            const { data, error } = await supabaseAdmin.from('professors').update(updates).eq('id', id)
                .select(`*, career:careers(id, name)`).single();
            if (error) throw error;
            return res.status(200).json({ professor: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'DELETE') {
        const id = (req.query.id as string | undefined) || (req.body?.id as string | undefined);
        if (!id) return res.status(400).json({ error: 'id es requerido' });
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
        const { data, error } = await supabaseAdmin.from('notifications')
            .select('id, content, type, created_at').eq('type', 'system')
            .order('created_at', { ascending: false }).limit(30);
        if (error) throw error;

        const seen = new Set<string>();
        const unique = (data || []).filter(n => {
            const key = `${n.content}-${n.created_at.substring(0, 16)}`;
            if (seen.has(key)) return false;
            seen.add(key); return true;
        });
        return res.status(200).json({ notifications: unique });
    }

    if (req.method === 'POST') {
        const { message, target_type, career_id, user_id, user_email } = req.body;
        if (!message?.trim()) return res.status(400).json({ error: 'El mensaje es requerido' });
        if (!['global', 'career', 'user'].includes(target_type))
            return res.status(400).json({ error: 'target_type debe ser global, career o user' });

        try {
            let userIds: string[] = [];

            if (target_type === 'user') {
                let resolvedId = user_id as string | undefined;
                if (!resolvedId && user_email) {
                    const { data: profile } = await supabaseAdmin
                        .from('profiles').select('id').eq('email', String(user_email).toLowerCase()).maybeSingle();
                    if (!profile) return res.status(404).json({ error: 'Usuario no encontrado con ese correo' });
                    resolvedId = profile.id;
                }
                if (!resolvedId) return res.status(400).json({ error: 'user_id o user_email es requerido' });
                userIds = [resolvedId];
            } else if (target_type === 'career') {
                if (!career_id) return res.status(400).json({ error: 'career_id es requerido para target_type=career' });
                userIds = await activeUserIds(career_id);
            } else {
                userIds = await activeUserIds();
            }

            if (userIds.length === 0) return res.status(200).json({ sent: 0, message: 'No hay usuarios en ese destino' });

            const notifications = userIds.map(uid => ({
                user_id: uid, type: 'system', title: message.trim(), body: '', content: message.trim(), is_read: false,
            }));

            const CHUNK = 500;
            for (let i = 0; i < notifications.length; i += CHUNK) {
                const { error } = await supabaseAdmin.from('notifications').insert(notifications.slice(i, i + CHUNK));
                if (error) throw error;
            }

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
// GET: list pending suggestions (optional ?status=approved|rejected|pending, default pending)
// PATCH: { id, action: 'approve'|'reject' }. Approve copies nickname to professor.
export async function adminNicknameSuggestions(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de administrador' });

    if (req.method === 'GET') {
        const status = (req.query.status as string) || 'pending';
        const professor_id = req.query.professor_id as string | undefined;
        try {
            let q = supabaseAdmin.from('professor_nickname_suggestions')
                .select('id, professor_id, suggested_by, nickname, status, created_at, reviewed_at, professor:professors(id, full_name, nickname), suggester:profiles!suggested_by(id, full_name)')
                .order('created_at', { ascending: false });
            if (status !== 'all') q = q.eq('status', status);
            if (professor_id) q = q.eq('professor_id', professor_id);
            const { data, error } = await q;
            if (error) throw error;
            return res.status(200).json({ suggestions: data });
        } catch (err) { return serverError(res, err); }
    }

    if (req.method === 'PATCH') {
        const { id, action } = req.body as { id?: string; action?: 'approve' | 'reject' };
        if (!id || !action) return res.status(400).json({ error: 'id y action son requeridos' });
        if (action !== 'approve' && action !== 'reject') return res.status(400).json({ error: 'action inválida' });

        try {
            const { data: sugg, error: fetchErr } = await supabaseAdmin.from('professor_nickname_suggestions')
                .select('id, professor_id, nickname, status').eq('id', id).single();
            if (fetchErr || !sugg) return res.status(404).json({ error: 'Sugerencia no encontrada' });
            if (sugg.status !== 'pending') return res.status(400).json({ error: 'La sugerencia ya fue revisada' });

            const newStatus = action === 'approve' ? 'approved' : 'rejected';
            const { error: updErr } = await supabaseAdmin.from('professor_nickname_suggestions')
                .update({ status: newStatus, reviewed_by: user!.id, reviewed_at: new Date().toISOString() })
                .eq('id', id);
            if (updErr) return res.status(400).json({ error: updErr.message });

            if (action === 'approve') {
                const { error: profErr } = await supabaseAdmin.from('professors')
                    .update({ nickname: sugg.nickname }).eq('id', sugg.professor_id);
                if (profErr) return res.status(400).json({ error: profErr.message });
            }

            return res.status(200).json({ success: true, status: newStatus });
        } catch (err) { return serverError(res, err); }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}
