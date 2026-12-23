const VARIANTS: Record<string, string> = { a: 'aáàä', e: 'eéèë', i: 'iíìï', o: 'oóòö', u: 'uúùü', n: 'nñ' };

/** Expresión para el operador imatch que encuentra «José» al escribir «jose». */
export function accentPattern(text: string): string {
    return text
        .normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/[aeioun]/g, letter => `[${VARIANTS[letter]}]`);
}

/** Un valor entrecomillado para usarlo dentro de .or(): lo que escriba la persona no puede agregar filtros. */
export function quoted(value: string): string {
    return `"${value.replace(/["\\]/g, '\\$&')}"`;
}
