import { supabaseAdmin } from './supabase';

type Action = 'delete_publication' | 'delete_comment' | 'warn_user' | 'ban_user' | 'unban_user'
    | 'role_change' | 'delete_user' | 'resolve_report' | 'dismiss_report' | 'delete_review' | 'send_notice';

interface Entry {
    moderatorId: string;
    action: Action;
    targetUserId?: string;
    targetContentId?: string;
    category?: string;
    reason?: string;
    meta?: Record<string, unknown>;
}

/** Bitácora de moderación. Si falla no detiene la acción, pero queda en el registro del servidor. */
export async function logAction({ moderatorId, action, targetUserId, targetContentId, category, reason, meta }: Entry): Promise<void> {
    const { error } = await supabaseAdmin.from('moderation_actions').insert({
        moderator_id: moderatorId,
        action_type: action,
        target_user_id: targetUserId ?? null,
        target_content_id: targetContentId ?? '',
        category: category || 'otro',
        reason: reason || '',
        meta: meta ?? {},
    });
    if (error) console.error('logAction:', action, error);
}
