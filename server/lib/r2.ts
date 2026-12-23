import { DeleteObjectsCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

// Lazy singleton for R2 S3-compatible client
let _client: S3Client | null = null;

export function getR2Client(): S3Client {
    if (!_client) {
        const accountId = process.env.R2_ACCOUNT_ID;
        const accessKeyId = process.env.R2_ACCESS_KEY_ID;
        const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

        // Endpoint S3 alterno para desarrollo local. En producción se usa la cuenta de R2.
        const customEndpoint = process.env.R2_ENDPOINT;

        if ((!accountId && !customEndpoint) || !accessKeyId || !secretAccessKey) {
            throw new Error('R2 credentials missing (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)');
        }

        _client = new S3Client({
            region: process.env.R2_REGION || 'auto',
            endpoint: customEndpoint || `https://${accountId}.r2.cloudflarestorage.com`,
            forcePathStyle: !!customEndpoint,
            credentials: { accessKeyId, secretAccessKey },
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
        });
    }
    return _client;
}

export function getR2Bucket(): string {
    const bucket = process.env.R2_BUCKET_NAME;
    if (!bucket) throw new Error('R2_BUCKET_NAME missing');
    return bucket;
}

export function getR2PublicUrl(): string {
    const publicUrl = process.env.R2_PUBLIC_URL;
    if (!publicUrl) throw new Error('R2_PUBLIC_URL missing');
    return publicUrl.replace(/\/$/, '');
}

export function buildPublicUrl(key: string): string {
    return `${getR2PublicUrl()}/${key}`;
}

/** El contenido ya no existe para nadie; si el almacenamiento falla solo se registra. */
export async function deleteFiles(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
        try {
            await getR2Client().send(new DeleteObjectsCommand({
                Bucket: getR2Bucket(),
                Delete: { Objects: keys.slice(i, i + 1000).map(Key => ({ Key })), Quiet: true },
            }));
        } catch (err) { console.error('deleteFiles:', err); }
    }
}

export const MAX_BYTES = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024 } as const;

/** Lee los primeros bytes: el tipo que declara quien sube no prueba nada. */
function sniff(bytes: Uint8Array): 'image' | 'video' | null {
    const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image';
    if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image';
    if (ascii(4, 8) === 'ftyp') return 'video';
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video';
    return null;
}

/** El archivo existe, es la foto o el video que dice ser y no pasa del límite. Si no, se borra. */
export async function isRealMedia(key: string, type?: string): Promise<boolean> {
    let valid = false;
    try {
        const file = await getR2Client().send(new GetObjectCommand({ Bucket: getR2Bucket(), Key: key, Range: 'bytes=0-15' }));
        const kind = sniff(await file.Body!.transformToByteArray());
        const size = Number(file.ContentRange?.split('/')[1] ?? file.ContentLength);
        valid = kind !== null && (!type || kind === type) && size <= MAX_BYTES[kind];
    } catch (err) {
        if ((err as Error).name === 'NoSuchKey') return false;
        throw err;
    }
    if (!valid) await deleteFiles([key]);
    return valid;
}
