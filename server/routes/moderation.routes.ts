import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser, requireAdmin } from '../lib/auth';
import { logAction } from '../lib/audit';
import { pageInfo, paging, serverError, text } from '../lib/http';
import { deleteFiles } from '../lib/r2';
import { withTargets } from '../lib/reports';
import { supabaseAdmin } from '../lib/supabase';
import { sendEmail } from '../lib/email';
import { warningTemplate, contentRemovedTemplate } from '../lib/email-templates';
import { background } from '../lib/background';
import { notify } from '../lib/notify';
import { isValidUUID, today } from '../lib/validate';

const VALID_CATEGORIES = ['spam', 'acoso', 'contenido_sexual', 'violencia', 'informacion_falsa', 'odio', 'otro'];

const CATEGORY_LABELS: Record<string, string> = {
    spam: 'Spam',
    acoso: 'Acoso o bullying',
    contenido_sexual: 'Contenido sexual inapropiado',
    violencia: 'Violencia o amenazas',
    informacion_falsa: 'Información falsa',
    odio: 'Discurso de odio',
    otro: 'Violación a las normas de la comunidad',
};

const MEDIA_KEY = /^posts\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+$/;

/** Por atender: `reviewed` lo dejaban versiones anteriores del panel y seguía sin resolverse. */
export const OPEN_REPORTS = ['pending', 'reviewed'];

/** Lo reportado ya no existe: sus reportes pendientes quedan atendidos. */
async function closeReports(moderatorId: string, targetId: string) {
    const { error } = await supabaseAdmin.from('reports')
        .update({ status: 'resolved', reviewed_by: moderatorId, resolved_at: new Date().toISOString(), resolution_note: 'Contenido retirado' })
        .eq('target_id', targetId).in('status', OPEN_REPORTS);
    if (error) throw error;
}

/** Quita una publicación con sus archivos, lo deja en la bitácora y le explica el motivo a quien la escribió. */
export async function removePublication(moderatorId: string, id: string, category: string, reason: string): Promise<boolean> {
    const { data: publication } = await supabaseAdmin.from('publications')
        .select('content, media, author:profiles!publications_user_id_fkey(id, email)').eq('id', id).maybeSingle();
    if (!publication) return false;
    const { error } = await supabaseAdmin.from('publications').delete().eq('id', id);
    if (error) throw error;

    const author = publication.author as unknown as { id: string; email: string };
    const media: { key?: string }[] = Array.isArray(publication.media) ? publication.media : [];
    await Promise.all([
        closeReports(moderatorId, id),
        deleteFiles(media.flatMap(m => m.key && MEDIA_KEY.test(m.key) ? [m.key] : [])),
        logAction({
            moderatorId, action: 'delete_publication', targetUserId: author.id, targetContentId: id, category, reason,
            meta: { content_preview: publication.content.slice(0, 100) },
        }),
    ]);
    notify({
        userId: author.id, type: 'moderation', url: '/guidelines',
        title: `Quitamos una de tus publicaciones: ${CATEGORY_LABELS[category]}`,
        body: reason || 'No cumplía las normas de la comunidad.',
    });
    background(sendEmail(author.email, 'Quitamos una de tus publicaciones en PotroNET', contentRemovedTemplate(reason, category)));
    return true;
}

// POST /moderation/publications/:id/remove
export async function moderationRemovePublication(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    const { category, reason } = req.body;
    if (!category || !VALID_CATEGORIES.includes(category))
        return res.status(400).json({ error: 'Elige un motivo' });

    if (!await removePublication(user.id, id, category, text(reason).slice(0, 500))) return res.status(404).json({ error: 'Publicación no encontrada' });
    return res.status(200).json({ message: 'Publicación eliminada' });
}

// POST /moderation/comments/:id/remove
export async function moderationRemoveComment(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    const { reason, category = 'otro' } = req.body ?? {};
    if (!VALID_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Elige un motivo' });

    try {
        const { data: comment } = await supabaseAdmin
            .from('publication_comments')
            .select('id, user_id, content, publication_id')
            .eq('id', id)
            .single();

        if (!comment) return res.status(404).json({ error: 'Comentario no encontrado' });

        const { error } = await supabaseAdmin.from('publication_comments').delete().eq('id', id);
        if (error) throw error;

        await closeReports(user.id, id);
        await logAction({
            moderatorId: user.id,
            action: 'delete_comment',
            targetUserId: comment.user_id,
            targetContentId: id,
            category: category || 'otro',
            reason: reason || '',
            meta: { content_preview: comment.content.slice(0, 100) },
        });
        notify({
            userId: comment.user_id, type: 'moderation', url: '/guidelines',
            title: 'Quitamos uno de tus comentarios', body: text(reason) || 'No cumplía las normas de la comunidad.',
        });

        return res.status(200).json({ message: 'Comentario eliminado' });
    } catch (err) { return serverError(res, err); }
}

// POST /moderation/reviews/:id/remove
export async function moderationRemoveReview(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    const { category } = req.body ?? {};
    if (!VALID_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Elige un motivo' });
    const reason = text(req.body.reason).slice(0, 500);

    const { data: review, error } = await supabaseAdmin.from('professor_reviews').delete().eq('id', id).select('user_id, comment').maybeSingle();
    if (error) throw error;
    if (!review) return res.status(404).json({ error: 'Reseña no encontrada' });

    await closeReports(user.id, id);
    // Sin decir de quién era: la reseña es anónima también para quien modera
    await logAction({
        moderatorId: user.id, action: 'delete_review', targetContentId: id, category, reason,
        meta: { content_preview: (review.comment ?? '').slice(0, 100) },
    });
    notify({
        userId: review.user_id, type: 'moderation', url: '/guidelines',
        title: `Quitamos una de tus reseñas: ${CATEGORY_LABELS[category]}`,
        body: reason || 'No cumplía las normas de la comunidad.',
    });
    return res.status(200).json({ message: 'Reseña eliminada' });
}

// POST /moderation/users/:id/warn
export async function moderationWarnUser(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    const { category, message } = req.body;
    if (!category || !VALID_CATEGORIES.includes(category))
        return res.status(400).json({ error: 'Elige un motivo' });
    if (!message?.trim())
        return res.status(400).json({ error: 'El mensaje de advertencia es requerido' });

    try {
        // Get target user
        const { data: targetUser } = await supabaseAdmin
            .from('profiles')
            .select('id, email, full_name, is_banned')
            .eq('id', id)
            .single();

        if (!targetUser) return res.status(404).json({ error: 'Usuario no encontrado' });
        if (targetUser.is_banned) return res.status(400).json({ error: 'Esta cuenta ya está suspendida' });

        // Insert warning
        const { data: warning, error } = await supabaseAdmin
            .from('user_warnings')
            .insert({ user_id: id, issued_by: user.id, category, message: message.trim() })
            .select()
            .single();
        if (error) throw error;

        // Audit log
        await logAction({
            moderatorId: user.id,
            action: 'warn_user',
            targetUserId: id,
            category,
            reason: message.trim(),
        });

        // In-app notification
        const categoryLabel = CATEGORY_LABELS[category];
        notify({
            userId: id,
            type: 'warning',
            title: `Recibiste una advertencia: ${categoryLabel}`,
            body: message.trim(),
            url: '/notifications',
        });

        // Email
        background(sendEmail(
            targetUser.email,
            'Recibiste una advertencia en PotroNET',
            warningTemplate(category, message.trim())
        ));

        return res.status(201).json({ warning });
    } catch (err) { return serverError(res, err); }
}

// GET /moderation/stats
export async function moderationStats(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    try {
        const [pendingReports, actionsToday, activeWarnings, recentActions] = await Promise.all([
            supabaseAdmin.from('reports').select('*', { count: 'exact', head: true }).in('status', OPEN_REPORTS),
            supabaseAdmin.from('moderation_actions').select('*', { count: 'exact', head: true })
                .gte('created_at', `${today()}T00:00:00-07:00`),
            supabaseAdmin.from('user_warnings').select('*', { count: 'exact', head: true }),
            supabaseAdmin.from('moderation_actions')
                .select('*, moderator:profiles!moderation_actions_moderator_id_fkey(id, full_name, avatar_url), target_user:profiles!moderation_actions_target_user_id_fkey(id, full_name)')
                .order('created_at', { ascending: false })
                .limit(10),
        ]);

        return res.status(200).json({
            stats: {
                pendingReports: pendingReports.count || 0,
                actionsToday: actionsToday.count || 0,
                activeWarnings: activeWarnings.count || 0,
            },
            recentActions: recentActions.data || [],
        });
    } catch (err) { return serverError(res, err); }
}

// GET /moderation/reports
export async function moderationReports(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    try {
        const status = (req.query.status as string) || 'pending';
        const page = paging(req);

        const { data, error, count } = await supabaseAdmin
            .from('reports')
            .select('*, reporter:profiles!reports_reporter_id_fkey(id, full_name, email)', { count: 'exact' })
            .in('status', status === 'pending' ? OPEN_REPORTS : [status])
            .order('created_at', { ascending: false })
            .range(page.from, page.to);

        if (error) throw error;
        return res.status(200).json({ reports: await withTargets(data), pagination: pageInfo(page, count) });
    } catch (err) { return serverError(res, err); }
}

// PATCH /moderation/reports/:id
export async function moderationResolveReport(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method !== 'PATCH') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    const { status, resolution_note } = req.body;
    const note = text(resolution_note).slice(0, 500);
    if (!['resolved', 'dismissed'].includes(status))
        return res.status(400).json({ error: 'Estado inválido' });

    try {
        const { data, error } = await supabaseAdmin
            .from('reports')
            .update({ status, reviewed_by: user.id, resolved_at: new Date().toISOString(), resolution_note: note })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

        await logAction({
            moderatorId: user.id,
            action: status === 'dismissed' ? 'dismiss_report' : 'resolve_report',
            targetContentId: id,
            reason: note,
        });

        return res.status(200).json({ report: data });
    } catch (err) { return serverError(res, err); }
}

// GET /moderation/users/:id/history
export async function moderationUserHistory(req: VercelRequest, res: VercelResponse, id: string) {
    if (!isValidUUID(id)) return res.status(400).json({ error: 'ID inválido' });
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!requireAdmin(user)) return res.status(403).json({ error: 'Se requieren permisos de moderador' });

    try {
        const [warnings, actions, reports] = await Promise.all([
            supabaseAdmin.from('user_warnings')
                .select('*, issued_by_profile:profiles!user_warnings_issued_by_fkey(id, full_name)')
                .eq('user_id', id)
                .order('created_at', { ascending: false }),
            supabaseAdmin.from('moderation_actions')
                .select('*, moderator:profiles!moderation_actions_moderator_id_fkey(id, full_name)')
                .eq('target_user_id', id)
                .order('created_at', { ascending: false }),
            supabaseAdmin.from('reports')
                .select('*')
                .eq('reporter_id', id)
                .order('created_at', { ascending: false })
                .limit(10),
        ]);

        return res.status(200).json({
            warnings: warnings.data || [],
            actions: actions.data || [],
            reports: reports.data || [],
        });
    } catch (err) { return serverError(res, err); }
}

// GET /moderation/log  (sudo only)
export async function moderationLog(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (user.role !== 'sudo') return res.status(403).json({ error: 'Solo sudo puede ver el log completo' });

    try {
        const { page, limit, from: offset } = paging(req, 25);
        const actionType = req.query.action_type as string;

        let query = supabaseAdmin
            .from('moderation_actions')
            .select(`
                *,
                moderator:profiles!moderation_actions_moderator_id_fkey(id, full_name, avatar_url),
                target_user:profiles!moderation_actions_target_user_id_fkey(id, full_name, email)
            `, { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (actionType) query = query.eq('action_type', actionType);

        const { data, error, count } = await query;
        if (error) throw error;

        return res.status(200).json({
            actions: data || [],
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        });
    } catch (err) { return serverError(res, err); }
}
