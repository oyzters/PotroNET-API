const BASE_URL = (process.env.FRONTEND_URL || 'https://potronet.com').replace(/\/$/, '');

const COLOR = { cobalt: '#0b4fd6', ink: '#0c1a33', muted: '#55627d', tint: '#eef3fd', border: '#dbe2ef' };

/** Escapa caracteres HTML para prevenir XSS en los correos */
function esc(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const link = (href: string, label: string) => `<a href="${esc(href)}" style="color:${COLOR.cobalt};">${label}</a>`;

interface Email {
    title: string;
    /** HTML ya escapado */
    intro: string;
    /** Recuadro con lo importante: un mensaje, un motivo. HTML ya escapado. */
    quote?: string;
    button: { label: string; href: string };
    /** Letra chica bajo el botón. HTML ya escapado. */
    note?: string;
}

function layout({ title, intro, quote, button, note }: Email): string {
    return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light" />
  <title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:${COLOR.ink};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
      <tr><td style="background:${COLOR.cobalt};padding:20px 28px;font-size:22px;font-weight:800;font-style:italic;color:#ffffff;">Potro<span style="color:#46c4ff;">NET</span></td></tr>
      <tr><td style="padding:32px 28px;">
        <h1 style="margin:0 0 12px;font-size:24px;line-height:1.25;">${esc(title)}</h1>
        <p style="margin:0 0 24px;font-size:16px;line-height:1.55;">${intro}</p>
        ${quote ? `<div style="margin:0 0 24px;padding:16px 18px;background:${COLOR.tint};font-size:16px;line-height:1.5;">${quote}</div>` : ''}
        <a href="${esc(button.href)}" style="display:inline-block;padding:13px 24px;background:${COLOR.cobalt};border-radius:4px;color:#ffffff;font-size:16px;font-weight:600;text-decoration:none;">${esc(button.label)}</a>
        ${note ? `<p style="margin:24px 0 0;font-size:14px;line-height:1.55;color:${COLOR.muted};">${note}</p>` : ''}
      </td></tr>
      <tr><td style="padding:20px 28px;border-top:1px solid ${COLOR.border};font-size:13px;line-height:1.5;color:${COLOR.muted};">
        PotroNET es un proyecto independiente de estudiantes. ${link(`${BASE_URL}/settings/notifications`, 'Elegir qué avisos recibo')}
      </td></tr>
    </table>
  </td></tr></table>
</body>
</html>`;
}

const CATEGORY_LABELS: Record<string, string> = {
    spam: 'Spam',
    acoso: 'Acoso o bullying',
    contenido_sexual: 'Contenido sexual inapropiado',
    violencia: 'Violencia o amenazas',
    informacion_falsa: 'Información falsa',
    odio: 'Discurso de odio',
    otro: 'Falta a las normas de la comunidad',
};

const reasonQuote = (category: string, detail: string) =>
    `<strong>${CATEGORY_LABELS[category] ?? CATEGORY_LABELS.otro}</strong>${detail ? `<br />${esc(detail)}` : ''}`;

const guidelines = () => link(`${BASE_URL}/guidelines`, 'normas de la comunidad');

export function firstMessageTemplate(senderName: string, messagePreview: string): string {
    return layout({
        title: `${senderName} te escribió`,
        intro: 'Es su primer mensaje para ti.',
        quote: esc(messagePreview),
        button: { label: 'Responder', href: `${BASE_URL}/messages` },
    });
}

export function firstMessageOfDayTemplate(senderName: string, messagePreview: string): string {
    return layout({
        title: `${senderName} te escribió hoy`,
        intro: 'Esto fue lo último que te mandó.',
        quote: esc(messagePreview),
        button: { label: 'Ver mensajes', href: `${BASE_URL}/messages` },
    });
}

export function unrespondedMessageTemplate(senderName: string, messagePreview: string, hoursAgo: number): string {
    return layout({
        title: `${senderName} espera tu respuesta`,
        intro: `Te escribió hace ${hoursAgo} ${hoursAgo === 1 ? 'hora' : 'horas'}.`,
        quote: esc(messagePreview),
        button: { label: 'Responder', href: `${BASE_URL}/messages` },
    });
}

export function notificationTemplate(title: string, body: string): string {
    return layout({
        title: 'Aviso del equipo de PotroNET',
        intro: esc(title),
        quote: body ? esc(body) : undefined,
        button: { label: 'Ver notificaciones', href: `${BASE_URL}/notifications` },
    });
}

export function friendRequestTemplate(senderName: string): string {
    return layout({
        title: `${senderName} quiere conectar contigo`,
        intro: 'Revisa su perfil y decide si aceptas.',
        button: { label: 'Ver solicitud', href: `${BASE_URL}/friends` },
    });
}

export function warningTemplate(category: string, message: string): string {
    return layout({
        title: 'Recibiste una advertencia',
        intro: 'El equipo de moderación revisó tu actividad y encontró una falta.',
        quote: reasonQuote(category, message),
        button: { label: 'Ver la advertencia', href: `${BASE_URL}/notifications` },
        note: `Si se repite, tu cuenta puede quedar suspendida. Aquí están las ${guidelines()}.`,
    });
}

export function contentRemovedTemplate(reason: string, category: string): string {
    return layout({
        title: 'Quitamos una de tus publicaciones',
        intro: 'El equipo de moderación la eliminó por este motivo.',
        quote: reasonQuote(category, reason),
        button: { label: 'Ir a PotroNET', href: `${BASE_URL}/feed` },
        note: `Si crees que fue un error, responde a este correo. Aquí están las ${guidelines()}.`,
    });
}

export function emailVerificationTemplate(email: string, href: string): string {
    return layout({
        title: 'Confirma tu correo',
        intro: `Con esto queda activa tu cuenta <strong>${esc(email)}</strong>.`,
        button: { label: 'Confirmar correo', href },
        note: 'Si no creaste una cuenta en PotroNET, ignora este mensaje.',
    });
}

export function passwordResetTemplate(email: string, href: string): string {
    return layout({
        title: 'Cambia tu contraseña',
        intro: `Alguien pidió cambiar la contraseña de <strong>${esc(email)}</strong>.`,
        button: { label: 'Elegir contraseña nueva', href },
        note: 'El enlace sirve una vez y vence en 1 hora. Si no lo pediste, ignora este mensaje: tu contraseña no cambia.',
    });
}

export function accountLockedTemplate(minutesLocked: number): string {
    return layout({
        title: 'Varios intentos fallidos en tu cuenta',
        intro: `Alguien escribió mal tu contraseña varias veces. Bloqueamos ese dispositivo por ${minutesLocked} minutos.`,
        button: { label: 'Cambiar contraseña', href: `${BASE_URL}/forgot-password` },
        note: 'Si fuiste tú, espera ese tiempo y vuelve a intentar. Si no, cambia tu contraseña.',
    });
}
