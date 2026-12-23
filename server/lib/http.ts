import type { VercelRequest, VercelResponse } from '@vercel/node';

/** Registra el detalle y responde sin exponerlo. */
export function serverError(res: VercelResponse, err: unknown) {
    console.error(err);
    return res.status(500).json({ error: 'Error interno del servidor' });
}

export interface Paging { page: number; limit: number; from: number; to: number }

export function paging(req: VercelRequest, defaultLimit = 20, maxLimit = 50): Paging {
    const page = Math.max(parseInt(req.query.page as string) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || defaultLimit, 1), maxLimit);
    return { page, limit, from: (page - 1) * limit, to: page * limit - 1 };
}

export function pageInfo({ page, limit }: Paging, total: number | null) {
    return { page, limit, total: total ?? 0, totalPages: Math.ceil((total ?? 0) / limit) };
}

/** Texto recortado, o cadena vacía si no es texto. */
export function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}
