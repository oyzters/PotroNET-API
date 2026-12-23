import { waitUntil } from '@vercel/functions';

/**
 * Trabajo que sigue después de responder (avisos, correos). En Vercel la función se
 * congela al responder: sin waitUntil esos envíos se pierden a medias.
 */
export function background(work: Promise<unknown>): void {
    waitUntil(work.catch(err => console.error('[background]', err)));
}
