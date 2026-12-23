import { supabaseAdmin } from './supabase';

/** Amistad = seguimiento mutuo. */
export async function getFriendIds(userId: string): Promise<string[]> {
    const [following, followers] = await Promise.all([
        supabaseAdmin.from('follows').select('following_id').eq('follower_id', userId),
        supabaseAdmin.from('follows').select('follower_id').eq('following_id', userId),
    ]);
    if (following.error) throw following.error;
    if (followers.error) throw followers.error;
    const followerIds = new Set(followers.data.map(f => f.follower_id));
    return following.data.map(f => f.following_id).filter(id => followerIds.has(id));
}

export async function areFriends(a: string, b: string): Promise<boolean> {
    const [ab, ba] = await Promise.all([
        supabaseAdmin.from('follows').select('id').eq('follower_id', a).eq('following_id', b).maybeSingle(),
        supabaseAdmin.from('follows').select('id').eq('follower_id', b).eq('following_id', a).maybeSingle(),
    ]);
    return !!ab.data && !!ba.data;
}
