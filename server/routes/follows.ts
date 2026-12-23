import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAuthUser } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabase';
import { getName, notify } from '../lib/notify';
import { getFriendIds } from '../lib/friends';
import { paging, serverError } from '../lib/http';
import { isValidUUID } from '../lib/validate';

// GET|POST /follows
export async function followsIndex(req: VercelRequest, res: VercelResponse) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    if (req.method === 'GET') return followsGet(req, res, user.id);
    if (req.method === 'POST') return followsPost(req, res, user.id);
    return res.status(405).json({ error: 'Method not allowed' });
}

// GET /follows/status/:userId
export async function followStatus(req: VercelRequest, res: VercelResponse, targetId: string) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    try {
        const [{ data: iFollow }, { data: followsMe }] = await Promise.all([
            supabaseAdmin.from('follows').select('id').eq('follower_id', user.id).eq('following_id', targetId).maybeSingle(),
            supabaseAdmin.from('follows').select('id').eq('follower_id', targetId).eq('following_id', user.id).maybeSingle(),
        ]);

        let status: 'none' | 'following' | 'follows_you' | 'friends' = 'none';
        if (iFollow && followsMe) status = 'friends';
        else if (iFollow) status = 'following';
        else if (followsMe) status = 'follows_you';

        return res.status(200).json({ status });
    } catch (err) { return serverError(res, err); }
}

// DELETE /follows/:userId
export async function followById(req: VercelRequest, res: VercelResponse, targetId: string) {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });
    if (!isValidUUID(targetId)) return res.status(400).json({ error: 'Persona inválida' });

    if (req.method === 'DELETE') return followDelete(req, res, user.id, targetId);
    return res.status(405).json({ error: 'Method not allowed' });
}

// --- Private handlers ---

async function followsGet(req: VercelRequest, res: VercelResponse, userId: string) {
    try {
        const type = (req.query.type as string) || 'friends';
        const targetUserId = (req.query.user_id as string) || userId;
        if (!isValidUUID(targetUserId)) return res.status(400).json({ error: 'Persona inválida' });
        const { page, limit, from: offset } = paging(req);

        // Conserva el orden de la lista y dice a quién sigue ya quien pregunta
        async function getProfiles(ids: string[]) {
            if (ids.length === 0) return [];
            const [profiles, mine] = await Promise.all([
                supabaseAdmin.from('profiles').select('id, full_name, avatar_url, bio, career:careers(id, name)').in('id', ids).eq('is_banned', false),
                supabaseAdmin.from('follows').select('following_id').eq('follower_id', userId).in('following_id', ids),
            ]);
            if (profiles.error) throw profiles.error;
            if (mine.error) throw mine.error;
            const byId = new Map(profiles.data.map(p => [p.id, p]));
            const following = new Set(mine.data.map(f => f.following_id));
            return ids.flatMap(id => byId.has(id) ? [{ ...byId.get(id)!, following: following.has(id) }] : []);
        }

        if (type === 'followers') {
            const { data, error, count } = await supabaseAdmin
                .from('follows')
                .select('follower_id', { count: 'exact' })
                .eq('following_id', targetUserId)
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);
            if (error) throw error;
            const users = await getProfiles((data || []).map(f => f.follower_id));
            return res.status(200).json({ users, pagination: { page, totalPages: Math.ceil((count || 0) / limit), total: count || 0 } });
        }

        if (type === 'following') {
            const { data, error, count } = await supabaseAdmin
                .from('follows')
                .select('following_id', { count: 'exact' })
                .eq('follower_id', targetUserId)
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);
            if (error) throw error;
            const users = await getProfiles((data || []).map(f => f.following_id));
            return res.status(200).json({ users, pagination: { page, totalPages: Math.ceil((count || 0) / limit), total: count || 0 } });
        }

        // type === 'friends' — mutual follows
        const { data: iFollow } = await supabaseAdmin
            .from('follows')
            .select('following_id')
            .eq('follower_id', targetUserId);
        const followingIds = (iFollow || []).map(f => f.following_id);

        if (followingIds.length === 0) {
            return res.status(200).json({ users: [], pagination: { page: 1, totalPages: 0, total: 0 } });
        }

        // Who among those also follows targetUserId back?
        const { data: mutual, count } = await supabaseAdmin
            .from('follows')
            .select('follower_id', { count: 'exact' })
            .eq('following_id', targetUserId)
            .in('follower_id', followingIds)
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        const users = await getProfiles((mutual || []).map(f => f.follower_id));
        return res.status(200).json({ users, pagination: { page, totalPages: Math.ceil((count || 0) / limit), total: count || 0 } });

    } catch (err) { return serverError(res, err); }
}

async function followsPost(req: VercelRequest, res: VercelResponse, userId: string) {
    const following_id = req.body.following_id;
    if (!isValidUUID(following_id)) return res.status(400).json({ error: 'Persona inválida' });
    if (following_id === userId) return res.status(400).json({ error: 'No puedes seguirte a ti mismo' });

    try {
        const { data: target } = await supabaseAdmin.from('profiles').select('is_banned').eq('id', following_id).maybeSingle();
        if (!target || target.is_banned) return res.status(404).json({ error: 'Esa persona ya no está en PotroNET' });

        // Check if already following
        const { data: existing } = await supabaseAdmin
            .from('follows').select('id')
            .eq('follower_id', userId).eq('following_id', following_id)
            .maybeSingle();
        if (existing) return res.status(400).json({ error: 'Ya sigues a este usuario' });

        const { data, error } = await supabaseAdmin
            .from('follows').insert({ follower_id: userId, following_id }).select().single();
        if (error) throw error;

        // Check if now mutual (friends)
        const { data: reverse } = await supabaseAdmin
            .from('follows').select('id')
            .eq('follower_id', following_id).eq('following_id', userId)
            .maybeSingle();

        const isFriends = !!reverse;

        // Send notification
        notify({
            userId: following_id, actorId: userId, type: 'follow', referenceId: userId,
            title: `${await getName(userId)} te empezó a seguir`, body: isFriends ? 'Ahora son amigos' : '', url: `/profile/${userId}`,
        });

        // Update is_message_request for existing messages if they just became friends
        if (isFriends) {
            await supabaseAdmin
                .from('messages')
                .update({ is_message_request: false })
                .or(`and(sender_id.eq.${userId},receiver_id.eq.${following_id}),and(sender_id.eq.${following_id},receiver_id.eq.${userId})`)
                .eq('is_message_request', true);
        }

        return res.status(201).json({ follow: data, is_friends: isFriends });
    } catch (err) { return serverError(res, err); }
}

async function followDelete(req: VercelRequest, res: VercelResponse, userId: string, targetId: string) {
    try {
        const { error } = await supabaseAdmin
            .from('follows').delete()
            .eq('follower_id', userId).eq('following_id', targetId);
        if (error) throw error;

        return res.status(200).json({ message: 'Dejaste de seguir al usuario' });
    } catch (err) { return serverError(res, err); }
}

// GET /follows/friends — a quién sigo y me sigue de vuelta
export async function friendsList(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const ids = await getFriendIds(user.id);
        if (ids.length === 0) return res.status(200).json({ friends: [] });
        const { data, error } = await supabaseAdmin
            .from('profiles').select('id, full_name, avatar_url')
            .in('id', ids).eq('is_banned', false).order('full_name');
        if (error) throw error;
        return res.status(200).json({ friends: data });
    } catch (err) { return serverError(res, err); }
}
