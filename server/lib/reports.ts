import { supabaseAdmin } from './supabase';

interface Report { report_type: string; target_id: string }
interface Target {
    text: string;
    media: { type: string; url: string }[];
    author: { id: string; full_name: string } | null;
    /** Página donde se ve, si tiene. */
    path: string | null;
}

const person = (value: unknown) => value as { id: string; full_name: string } | null;

/** Agrega a cada reporte lo que se reportó; `target` es null si ya no existe. */
export async function withTargets<T extends Report>(reports: T[]): Promise<(T & { target: Target | null })[]> {
    const ids = (type: string) => [...new Set(reports.filter(r => r.report_type === type).map(r => r.target_id))];
    const [publications, comments, users, reviews] = await Promise.all([
        supabaseAdmin.from('publications').select('id, content, media, author:profiles!publications_user_id_fkey(id, full_name)').in('id', ids('publication')),
        supabaseAdmin.from('publication_comments').select('id, content, publication_id, author:profiles!publication_comments_user_id_fkey(id, full_name)').in('id', ids('comment')),
        supabaseAdmin.from('profiles').select('id, full_name, bio').in('id', ids('user')),
        // La reseña es anónima también para quien modera
        supabaseAdmin.from('professor_reviews').select('id, comment, professor_id').in('id', ids('review')),
    ]);
    for (const result of [publications, comments, users, reviews]) if (result.error) throw result.error;

    const targets = new Map<string, Target>();
    for (const p of publications.data!) targets.set(`publication:${p.id}`, { text: p.content, media: p.media ?? [], author: person(p.author), path: `/post/${p.id}` });
    for (const c of comments.data!) targets.set(`comment:${c.id}`, { text: c.content, media: [], author: person(c.author), path: `/post/${c.publication_id}` });
    for (const u of users.data!) targets.set(`user:${u.id}`, { text: u.bio ?? '', media: [], author: { id: u.id, full_name: u.full_name }, path: `/profile/${u.id}` });
    for (const r of reviews.data!) targets.set(`review:${r.id}`, { text: r.comment ?? '', media: [], author: null, path: `/professors/${r.professor_id}` });
    return reports.map(report => ({ ...report, target: targets.get(`${report.report_type}:${report.target_id}`) ?? null }));
}
