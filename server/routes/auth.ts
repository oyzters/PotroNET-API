import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';
import { getSession } from '../lib/auth';
import { getClientIP } from '../lib/rate-limit';
import { supabaseAdmin } from '../lib/supabase';
import { sendEmail } from '../lib/email';
import { emailVerificationTemplate, passwordResetTemplate, accountLockedTemplate } from '../lib/email-templates';

const SUSPENDED = 'Tu cuenta está suspendida. Escribe al equipo de PotroNET si crees que es un error.';

// Password complexity: min 10 chars, 1 uppercase, 1 number, 1 special char
function validatePassword(password: string): string | null {
    if (password.length < 10) return 'La contraseña debe tener al menos 10 caracteres';
    if (!/[A-Z]/.test(password)) return 'La contraseña debe incluir al menos una letra mayúscula';
    if (!/[0-9]/.test(password)) return 'La contraseña debe incluir al menos un número';
    return null;
}

const trimSlash = (url: string) => url.replace(/\/$/, '');
const frontendUrl = () => trimSlash(process.env.FRONTEND_URL || 'https://potronet.com');
const adminUrl = () => trimSlash(process.env.ADMIN_URL || 'https://admin.potronet.com');

/** El enlace lleva a la app que lo pidió; cualquier otro origen se ignora. */
function resetPasswordUrl(redirectTo: unknown): string {
    const fromAdmin = typeof redirectTo === 'string' && redirectTo.startsWith(`${adminUrl()}/`);
    return `${fromAdmin ? adminUrl() : frontendUrl()}/reset-password`;
}

// El token se canjea en nuestra página y no en la de Auth: los correos institucionales
// abren los enlaces para revisarlos y así no lo gastan antes que la persona.
const verifyEmailUrl = (token: string) => `${frontendUrl()}/verify-email?token=${token}`;

// 5 fallos en 15 minutos bloquean 15 minutos esa cuenta DESDE ESA RED:
// si fuera solo por correo, cualquiera podría dejar fuera a otra persona.
const loginAttempts = new Map<string, { count: number; lockUntil: number; windowStart: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

// Per-email rate limit for reset/verify: max 3 per hour
const sensitiveEmailRequests = new Map<string, { count: number; windowStart: number }>();
const MAX_SENSITIVE_PER_HOUR = 3;
const SENSITIVE_WINDOW_MS = 60 * 60 * 1000;

function checkSensitiveEmailLimit(email: string): boolean {
    const now = Date.now();
    const entry = sensitiveEmailRequests.get(email);
    if (!entry || now - entry.windowStart > SENSITIVE_WINDOW_MS) {
        sensitiveEmailRequests.set(email, { count: 1, windowStart: now });
        return false;
    }
    if (entry.count >= MAX_SENSITIVE_PER_HOUR) return true;
    entry.count++;
    return false;
}

// Ensure minimum response time to prevent timing-based email enumeration
async function minDelay(start: number, minMs = 400): Promise<void> {
    const elapsed = Date.now() - start;
    if (elapsed < minMs) await new Promise(r => setTimeout(r, minMs - elapsed));
}

// POST /auth/login
export async function login(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Escribe tu correo y contraseña' });

    const emailKey = String(email).toLowerCase().trim();
    const lockKey = `${getClientIP(req)}|${emailKey}`;
    const now = Date.now();

    // Check account lockout
    const attempt = loginAttempts.get(lockKey);
    if (attempt && now < attempt.lockUntil) {
        const remaining = Math.ceil((attempt.lockUntil - now) / 60000);
        return res.status(429).json({
            error: `Demasiados intentos. Espera ${remaining} ${remaining === 1 ? 'minuto' : 'minutos'} o recupera tu contraseña.`,
        });
    }
    // Reset window if expired
    if (attempt && now - attempt.windowStart > LOCKOUT_WINDOW_MS) {
        loginAttempts.delete(lockKey);
    }

    try {
        const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!);
        const { data, error } = await supabase.auth.signInWithPassword({
            email: emailKey,
            password,
        });

        if (error?.code === 'user_banned') {
            return res.status(403).json({ error: SUSPENDED });
        }
        if (error?.code === 'email_not_confirmed') {
            return res.status(403).json({ error: 'EMAIL_NOT_VERIFIED', email: emailKey });
        }
        if (error) {
            // Track failed attempt
            const entry = loginAttempts.get(lockKey) || { count: 0, lockUntil: 0, windowStart: now };
            entry.count++;
            if (entry.count >= MAX_LOGIN_ATTEMPTS) {
                entry.lockUntil = now + LOCKOUT_DURATION_MS;
                const lockMinutes = Math.ceil(LOCKOUT_DURATION_MS / 60000);
                // Solo a cuentas que existen: el correo lo escribió quien intenta entrar
                const { data: account } = await supabaseAdmin.from('profiles').select('id').eq('email', emailKey).maybeSingle();
                if (account) await sendEmail(emailKey, 'Varios intentos fallidos en tu cuenta de PotroNET', accountLockedTemplate(lockMinutes));
            }
            loginAttempts.set(lockKey, entry);
            return res.status(401).json({ error: 'Correo o contraseña incorrectos' });
        }

        // Clear failed attempts on success
        loginAttempts.delete(lockKey);

        if (!data.user.email_confirmed_at) {
            return res.status(403).json({ error: 'EMAIL_NOT_VERIFIED', email: data.user.email });
        }

        return res.status(200).json({
            user: { id: data.user.id, email: data.user.email },
            session: {
                access_token: data.session.access_token,
                refresh_token: data.session.refresh_token,
                expires_at: data.session.expires_at,
            },
        });
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}

// POST /auth/register
const ALLOWED_DOMAIN = '@potros.itson.edu.mx';

export async function register(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { email, password, full_name } = req.body;

    if (!email || !password || !full_name)
        return res.status(400).json({ error: 'Escribe tu nombre, correo y contraseña' });

    if (!email.toLowerCase().endsWith(ALLOWED_DOMAIN))
        return res.status(400).json({ error: `Solo se permiten correos institucionales con dominio ${ALLOWED_DOMAIN}` });

    const passwordError = validatePassword(password);
    if (passwordError) return res.status(400).json({ error: passwordError });

    try {
        const { data, error } = await supabaseAdmin.auth.admin.createUser({
            email: email.toLowerCase(),
            password,
            email_confirm: false,
            user_metadata: { full_name },
        });

        if (error?.code === 'email_exists') return res.status(409).json({ error: 'Ya hay una cuenta con ese correo. Inicia sesión o recupera tu contraseña.' });
        if (error) {
            console.error('[auth] No se pudo crear la cuenta:', error.message);
            return res.status(400).json({ error: 'No se pudo crear la cuenta. Revisa tus datos.' });
        }

        await supabaseAdmin.from('profiles').upsert({
            id: data.user.id,
            email: data.user.email!,
            full_name,
        }, { onConflict: 'id' });

        const { data: linkData } = await supabaseAdmin.auth.admin.generateLink({
            type: 'signup',
            email: email.toLowerCase(),
            password,
        });

        if (linkData?.properties?.hashed_token) {
            await sendEmail(
                email.toLowerCase(),
                'Verifica tu correo - PotroNET',
                emailVerificationTemplate(email.toLowerCase(), verifyEmailUrl(linkData.properties.hashed_token)),
            );
        }

        return res.status(201).json({
            message: 'Cuenta creada. Revisa tu correo institucional para verificar tu cuenta antes de iniciar sesión.',
            user: { id: data.user.id, email: data.user.email },
        });
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}

// POST /auth/forgot-password
export async function forgotPassword(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { email, redirect_to } = req.body;
    if (!email) return res.status(400).json({ error: 'Escribe tu correo' });

    const start = Date.now();
    const emailKey = String(email).toLowerCase().trim();

    // Per-email rate limit: 3 requests/hour
    if (checkSensitiveEmailLimit(emailKey)) {
        await minDelay(start);
        return res.status(200).json({ message: 'Si el correo está registrado, recibirás instrucciones para recuperar tu contraseña.' });
    }

    try {
        const { data, error } = await supabaseAdmin.auth.admin.generateLink({
            type: 'recovery',
            email: emailKey,
        });

        if (!error && data?.properties?.hashed_token) {
            await sendEmail(
                emailKey,
                'Recuperar contraseña - PotroNET',
                passwordResetTemplate(emailKey, `${resetPasswordUrl(redirect_to)}?token=${data.properties.hashed_token}`),
            );
        }
    } catch { /* intentionally silent — no email enumeration */ }

    await minDelay(start);
    return res.status(200).json({ message: 'Si el correo está registrado, recibirás instrucciones para recuperar tu contraseña.' });
}

// POST /auth/resend-verification
export async function resendVerification(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Escribe tu correo' });

    const start = Date.now();
    const emailKey = String(email).toLowerCase().trim();

    // Per-email rate limit: 3 requests/hour
    if (checkSensitiveEmailLimit(emailKey)) {
        await minDelay(start);
        return res.status(200).json({ message: 'Si tu correo está pendiente de verificación, recibirás un nuevo enlace.' });
    }

    try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data, error } = await (supabaseAdmin.auth.admin as any).generateLink({
            type: 'signup',
            email: emailKey,
        });

        if (!error && data?.properties?.hashed_token) {
            await sendEmail(
                emailKey,
                'Verifica tu correo - PotroNET',
                emailVerificationTemplate(emailKey, verifyEmailUrl(data.properties.hashed_token)),
            );
        }
    } catch { /* intentionally silent — no email enumeration */ }

    await minDelay(start);
    return res.status(200).json({ message: 'Si tu correo está pendiente de verificación, recibirás un nuevo enlace.' });
}

// GET /auth/me
export async function me(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    const { user, banned } = await getSession(req);
    if (banned) return res.status(403).json({ error: SUSPENDED });
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    try {
        const { data: profile, error } = await supabaseAdmin
            .from('profiles')
            .select(`*, career:careers(id, name)`)
            .eq('id', user.id)
            .single();

        if (error) return res.status(404).json({ error: 'Perfil no encontrado' });
        return res.status(200).json({ user: profile });
    } catch { return res.status(500).json({ error: 'Error interno del servidor' }); }
}
