// Datos de prueba para la base LOCAL. Se niega a correr contra cualquier otra.
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

dotenv.config({ path: fileURLToPath(new URL('../.env.local', import.meta.url)), quiet: true });
const url = process.env.SUPABASE_URL ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(url)) {
    console.error('seed-local solo corre contra Supabase local.');
    process.exit(1);
}
const db = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const must = async (q) => {
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return data;
};

const PASSWORD = 'Potro12345';
const img = (seed, w = 1200, h = 900) => `https://picsum.photos/seed/${seed}/${w}/${h}`;
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

const careers = await must(db.from('careers').select('id, name'));
const career = (q) => (careers.find((c) => c.name.includes(q)) ?? careers[0]).id;

const people = [
    ['ana', 'Ana Lucía Robles', 'Software', 6, 'sudo', 'Backend, café y senderismo. Doy asesorías de estructuras de datos.'],
    ['bruno', 'Bruno Félix', 'Software', 6, 'user', 'Intentando que compile.'],
    ['carla', 'Carla Montaño', 'Diseño', 4, 'user', 'Diseño gráfico. Carteles, fanzines y fotografía análoga.'],
    ['diego', 'Diego Armenta', 'Civil', 8, 'admin', 'Moderador. Escríbeme si algo anda mal.'],
    ['elena', 'Elena Valenzuela', 'Educación', 2, 'user', ''],
    ['fer', 'Fernanda Guadalupe Castro de la Peña', 'Economía', 5, 'user', 'Finanzas y voleibol.'],
    ['gael', 'Gael Soto', 'Derecho', 3, 'user', 'Debate y ajedrez.'],
];
const id = {};
for (const [key, full_name, c, semester, role, bio] of people) {
    const { data, error } = await db.auth.admin.createUser({
        email: `${key}@potros.itson.edu.mx`,
        password: PASSWORD,
        email_confirm: true,
        user_metadata: { full_name },
    });
    if (error) throw error;
    id[key] = data.user.id;
    await must(db.from('profiles').update({
        full_name,
        career_id: career(c),
        semester,
        role,
        bio,
        avatar_url: ['elena', 'gael'].includes(key) ? '' : img(`avatar-${key}`, 300, 300),
        cover_url: ['ana', 'carla'].includes(key) ? img(`cover-${key}`, 1500, 500) : '',
        interests: key === 'ana' ? ['programación', 'senderismo', 'café'] : [],
    }).eq('id', id[key]));
}

// Amistad = seguimiento mutuo. Gael sigue a Ana, pero Ana no lo sigue de vuelta.
const mutual = [['ana', 'bruno'], ['ana', 'carla'], ['ana', 'diego'], ['bruno', 'carla'], ['ana', 'fer']];
await must(db.from('follows').insert([
    ...mutual.flatMap(([a, b]) => [
        { follower_id: id[a], following_id: id[b] },
        { follower_id: id[b], following_id: id[a] },
    ]),
    { follower_id: id.gael, following_id: id.ana },
    { follower_id: id.ana, following_id: id.elena },
]));

const image = (seed, w, h) => ({ type: 'image', url: img(seed, w, h) });
const posts = [
    ['bruno', '¿Alguien tiene apuntes de Sistemas Distribuidos? El examen es el jueves y falté dos clases.', ['software', 'examen'], [], 12],
    ['carla', 'Quedaron listos los carteles de la semana cultural. Los pegamos mañana en el edificio de artes.', ['arte'], [image('cartel-a', 900, 1200), image('cartel-b'), image('cartel-c')], 55],
    ['ana', 'Abrí dos horarios más de asesoría de estructuras de datos: martes y jueves a las 4 en la biblioteca. Traigan sus dudas anotadas para aprovechar el tiempo.\n\nSi no alcanzan lugar, mándenme mensaje.', ['asesorías'], [], 130],
    ['diego', 'Recordatorio: la fecha límite para dar de baja materias es este viernes.', ['avisos'], [], 260],
    ['fer', '', [], [image('volei', 1200, 800)], 400],
    ['elena', 'Primera semana del semestre y ya me perdí tres veces buscando el salón.', [], [], 700],
    ['gael', 'Buscamos una persona más para el equipo de debate. Entrenamos los miércoles.', ['debate'], [image('debate')], 1500],
    ['ana', 'Así se ve el campus a las 7 de la mañana.', ['campus'], [image('campus', 1600, 900)], 3000],
];
const pubs = await must(db.from('publications').insert(posts.map(([who, content, tags, media, min]) => ({
    user_id: id[who], content, tags, media, image_url: media[0]?.url ?? null, created_at: ago(min),
}))).select().order('created_at', { ascending: false }));
await must(db.from('publications').insert(Array.from({ length: 25 }, (_, i) => ({
    user_id: id[people[i % people.length][0]],
    content: `Publicación de relleno número ${i + 1} para probar el desplazamiento.`,
    created_at: ago(4000 + i * 90),
}))));
await must(db.from('publication_likes').insert([
    ...['ana', 'carla', 'diego'].map((k) => ({ user_id: id[k], publication_id: pubs[0].id })),
    ...['ana', 'bruno', 'fer', 'gael', 'elena'].map((k) => ({ user_id: id[k], publication_id: pubs[1].id })),
    { user_id: id.bruno, publication_id: pubs[2].id },
]));
await must(db.from('publication_comments').insert([
    { publication_id: pubs[0].id, user_id: id.ana, content: 'Te los paso en la tarde, tengo todo hasta la unidad 3.' },
    { publication_id: pubs[0].id, user_id: id.carla, content: 'Suerte con ese examen.' },
    { publication_id: pubs[1].id, user_id: id.ana, content: 'Quedaron increíbles.' },
]));

const story = (who, seed, min, text_overlays = []) => ({
    user_id: id[who],
    media_url: img(seed, 1080, 1920),
    media_type: 'image',
    text_overlays,
    created_at: ago(min),
    expires_at: ago(min - 24 * 60),
});
await must(db.from('stories').insert([
    story('bruno', 'story-b1', 50),
    story('bruno', 'story-b2', 40),
    story('carla', 'story-c1', 200, [{ id: 'o1', text: 'Montaje listo', x: 50, y: 30, color: '#ffffff', mentions: [] }]),
    story('gael', 'story-g1', 30),
]));

await must(db.from('messages').insert([
    { sender_id: id.bruno, receiver_id: id.ana, content: '¡Hola! ¿Sí me pasas los apuntes?', created_at: ago(90), is_read: true, is_message_request: false },
    { sender_id: id.ana, receiver_id: id.bruno, content: 'Claro, al rato los subo', created_at: ago(85), is_read: true, is_message_request: false },
    { sender_id: id.bruno, receiver_id: id.ana, content: 'Mil gracias', created_at: ago(20), is_read: false, is_message_request: false },
    { sender_id: id.gael, receiver_id: id.ana, content: 'Hola, ¿todavía hay lugar en la asesoría del martes?', created_at: ago(200), is_read: false, is_message_request: true },
]));

const profs = await must(db.from('professors').insert([
    { full_name: 'Marta Escobedo Ruiz', department: 'Computación', career_id: career('Software'), is_approved: true },
    { full_name: 'Luis Ángel Portillo', department: 'Matemáticas', career_id: career('Software'), is_approved: true },
    { full_name: 'Irene Salcido', department: 'Diseño', career_id: career('Diseño'), is_approved: true },
]).select());
await must(db.from('professor_reviews').insert([
    { professor_id: profs[0].id, user_id: id.bruno, teaching_quality: 5, clarity: 4, student_treatment: 5, exam_difficulty: 4, overall_rating: 4.5, comment: 'Explica muy bien, pero sus exámenes son largos.', subject_name: 'Bases de Datos' },
    { professor_id: profs[1].id, user_id: id.bruno, teaching_quality: 3, clarity: 2, student_treatment: 3, exam_difficulty: 5, overall_rating: 2.6, comment: '', subject_name: 'Cálculo' },
]));
await must(db.from('professor_requests').insert({ requested_by: id.elena, professor_name: 'Raúl Encinas', department: 'Educación', career_id: career('Educación') }));
await must(db.from('tutoring_offers').insert({ tutor_id: id.ana, subject_name: 'Estructuras de Datos', description: 'Árboles, grafos y complejidad.', schedule: 'Martes y jueves 16:00' }));
await must(db.from('career_subjects').insert(
    ['Programación I', 'Cálculo I', 'Estructuras de Datos', 'Bases de Datos', 'Redes', 'Sistemas Distribuidos']
        .map((name, i) => ({ career_id: career('Software'), name, semester: i + 1, credits: 6 })),
));
await must(db.from('reports').insert({ reporter_id: id.elena, report_type: 'publication', target_id: pubs[6].id, reason: 'spam', description: 'Se repite cada semana.' }));
await must(db.from('notifications').insert([
    { user_id: id.ana, type: 'follow', title: 'Gael Soto te empezó a seguir', content: 'Gael Soto te empezó a seguir', body: 'Visita su perfil', is_read: false, created_at: ago(35) },
    { user_id: id.ana, type: 'system', title: 'Te damos la bienvenida a PotroNET', content: 'Te damos la bienvenida a PotroNET', body: 'Completa tu perfil', is_read: true, created_at: ago(9000) },
]));

console.log(`Usuarios: ${people.map((p) => p[0]).join(', ')} @potros.itson.edu.mx`);
console.log(`Contraseña de todos: ${PASSWORD}. ana es sudo y diego es admin.`);
