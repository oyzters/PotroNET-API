import { createHash } from 'crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const WINDOW_MS = 60_000;

/** Máximo de peticiones por minuto. */
const MAX = {
    // Contraseñas y correos: por cuenta y por red
    credentials: 10,
    credentialsPerIp: 100,
    // Uso normal: por sesión. En el campus miles de personas salen por la misma IP.
    write: 60,
    read: 200,
    // Tope por red, para que no baste con inventar sesiones
    perIp: 3000,
} as const;

// En memoria: cada instancia lleva su propia cuenta
const store = new Map<string, { count: number; resetAt: number }>();
let lastCleanup = Date.now();

function hit(key: string, max: number, now: number) {
    let entry = store.get(key);
    if (!entry || now > entry.resetAt) {
        entry = { count: 0, resetAt: now + WINDOW_MS };
        store.set(key, entry);
    }
    entry.count++;
    return { max, remaining: Math.max(0, max - entry.count), resetAt: entry.resetAt, limited: entry.count > max };
}

export function getClientIP(req: VercelRequest): string {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string') return forwarded.split(',')[0].trim();
    return req.socket?.remoteAddress ?? 'unknown';
}

/** Devuelve true si ya respondió 429. */
export function rateLimit(req: VercelRequest, res: VercelResponse, pathSegments: string[]): boolean {
    const now = Date.now();
    if (now - lastCleanup > WINDOW_MS) {
        lastCleanup = now;
        for (const [key, entry] of store) if (now > entry.resetAt) store.delete(key);
    }

    const ip = getClientIP(req);
    const method = req.method ?? 'GET';
    const resource = pathSegments[0] ?? '';
    const checks = [hit(`ip:${ip}`, MAX.perIp, now)];

    if (resource === 'auth' && method === 'POST') {
        const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 200) : '';
        checks.push(
            hit(`cred-ip:${ip}`, MAX.credentialsPerIp, now),
            hit(`cred:${pathSegments[1]}:${email || ip}`, MAX.credentials, now),
        );
    } else {
        const authorization = req.headers.authorization;
        const client = authorization ? createHash('sha256').update(authorization).digest('base64') : ip;
        const reading = method === 'GET' || method === 'HEAD';
        checks.push(hit(`${client}:${resource}:${reading ? 'read' : 'write'}`, reading ? MAX.read : MAX.write, now));
    }

    const strictest = checks.find(c => c.limited) ?? checks[checks.length - 1];
    res.setHeader('X-RateLimit-Limit', strictest.max);
    res.setHeader('X-RateLimit-Remaining', strictest.remaining);
    res.setHeader('X-RateLimit-Reset', Math.ceil(strictest.resetAt / 1000));
    if (!strictest.limited) return false;

    const retryAfter = Math.ceil((strictest.resetAt - now) / 1000);
    res.setHeader('Retry-After', retryAfter);
    res.status(429).json({ error: `Demasiados intentos. Espera ${retryAfter} segundos.`, retryAfter });
    return true;
}
