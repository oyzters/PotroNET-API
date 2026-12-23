const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUUID(id: unknown): id is string {
    return typeof id === 'string' && UUID_RE.test(id);
}

/** Enlace que se puede abrir sin riesgo: nada de javascript: ni data:. */
export function isWebUrl(value: string): boolean {
    try {
        return ['https:', 'http:'].includes(new URL(value).protocol);
    } catch { return false; }
}

/** Fecha de hoy en Sonora, como AAAA-MM-DD. */
export function today(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Hermosillo' });
}
