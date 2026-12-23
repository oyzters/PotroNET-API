import { buildPublicUrl } from './r2';

const MEDIA_URL = /^https?:\/\/\S+\.(jpe?g|png|gif|webp|mp4|webm)$/i;
const VIDEO_URL = /\.(mp4|webm)$/i;

type Media = { type: 'image' | 'video'; url: string };

/** Una foto se guarda como su URL. Solo cuentan las nuestras: una imagen de otro sitio delataría la IP de quien lee. */
export function mediaIn(content: string): Media | null {
    if (!MEDIA_URL.test(content) || !content.startsWith(buildPublicUrl(''))) return null;
    return { type: VIDEO_URL.test(content) ? 'video' : 'image', url: content };
}

/** Una línea para listas, avisos y correos. */
export function previewMessage(content: string): string {
    const media = mediaIn(content);
    if (media) return media.type === 'video' ? 'Video' : 'Foto';
    return content.length > 120 ? `${content.slice(0, 120)}…` : content;
}
