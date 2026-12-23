import type { VercelRequest, VercelResponse } from '@vercel/node';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { nanoid } from 'nanoid';
import { getAuthUser } from '../lib/auth';
import { buildPublicUrl, getR2Bucket, getR2Client, MAX_BYTES } from '../lib/r2';

const EXTENSIONS = new Map([
    ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['video/mp4', 'mp4'], ['video/webm', 'webm'],
]);
const FOLDERS = ['posts', 'stories', 'messages'];
const EXPIRES_SECONDS = 120;

// POST /uploads/signed-url — permiso para subir un archivo directo al almacenamiento
export async function uploadsSignedUrl(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'No autenticado' });

    const { fileType, fileSize, folder = 'posts' } = req.body ?? {};
    const extension = EXTENSIONS.get(fileType);
    if (!extension) return res.status(400).json({ error: 'Solo se aceptan fotos JPG, PNG o WebP y videos MP4 o WebM' });
    if (!FOLDERS.includes(folder)) return res.status(400).json({ error: 'Destino inválido' });
    const kind = fileType.startsWith('video/') ? 'video' : 'image';
    if (!Number.isInteger(fileSize) || fileSize <= 0) return res.status(400).json({ error: 'El archivo está vacío' });
    if (fileSize > MAX_BYTES[kind])
        return res.status(400).json({ error: `${kind === 'image' ? 'La foto' : 'El video'} no puede pasar de ${MAX_BYTES[kind] / 1024 / 1024} MB` });

    // El nombre original no se guarda: puede traer datos personales y la liga es pública
    const [year, month] = new Date().toISOString().split('-');
    const key = `${folder}/${year}/${month}/${nanoid(21)}.${extension}`;
    // Tipo y tamaño van firmados: no se puede subir otra cosa con este permiso
    const signedUrl = await getSignedUrl(
        getR2Client(),
        new PutObjectCommand({ Bucket: getR2Bucket(), Key: key, ContentType: fileType, ContentLength: fileSize }),
        { expiresIn: EXPIRES_SECONDS, signableHeaders: new Set(['host', 'content-type', 'content-length']) },
    );
    return res.status(200).json({ signedUrl, key, publicUrl: buildPublicUrl(key), expiresIn: EXPIRES_SECONDS });
}
