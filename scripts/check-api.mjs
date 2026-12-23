// Pruebas de permisos de la API contra la base LOCAL. Necesita `npm run dev` corriendo.
// No usa llaves: entra como cualquier persona y revisa la base en el contenedor local.
//   node scripts/check-api.mjs
import { execFileSync } from 'node:child_process';

const API = 'http://localhost:3000/api';
const sql = query => execFileSync('docker', ['exec', 'supabase_db_potronet', 'psql', '-U', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', query]).toString().trim();
const count = query => Number(sql(`select count(*) from ${query}`));

async function enter(name) {
    const res = await fetch(`${API}/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `${name}@potros.itson.edu.mx`, password: 'Potro12345' }),
    });
    const { session, error } = await res.json();
    if (!session) throw new Error(`${name} no pudo entrar: ${error}`);
    const { sub } = JSON.parse(Buffer.from(session.access_token.split('.')[1], 'base64url'));
    const call = async (method, path, body) => {
        const response = await fetch(API + path, {
            method, body: body && JSON.stringify(body),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        });
        return { status: response.status, ...await response.json() };
    };
    return Object.assign(call, { id: sub });
}

let failed = 0;
const check = (name, ok, detail) => {
    if (!ok) failed++;
    console.log(`${ok ? 'OK   ' : 'FALLA'} ${name}${ok || detail === undefined ? '' : ` → ${JSON.stringify(detail)?.slice(0, 200)}`}`);
};
const expect = (name, res, status) => check(name, res.status === status, res);

const [ana, bruno, carla, diego] = await Promise.all(['ana', 'bruno', 'carla', 'diego'].map(enter)); // ana: sudo, diego: admin
if (count(`profiles where id = '${bruno.id}'`) !== 1) {
    console.error('La API no está usando la base local. No se hizo ninguna prueba.');
    process.exit(1);
}
const started = sql('select now()');
const NOWHERE = '11111111-1111-4111-8111-111111111111';
const tag = `prueba ${Date.now()}`;

// Sin sesión
for (const path of ['/publications', `/profiles/${ana.id}`, '/professors', '/resources', '/tutoring', `/schedules?user_id=${ana.id}`, `/subjects/user?user_id=${ana.id}`, '/rankings', '/admin/stats', '/moderation/log']) {
    check(`${path.split('?')[0].replace(ana.id, ':id')} pide sesión`, (await fetch(API + path)).status === 401);
}
check('las carreras son públicas', (await fetch(`${API}/careers`)).status === 200);

// Perfiles
const other = await bruno('GET', `/profiles/${ana.id}`);
check('un perfil ajeno no trae el correo', other.status === 200 && !('email' in other.profile), Object.keys(other.profile ?? {}));
const own = (await bruno('GET', `/profiles/${bruno.id}`)).profile;
check('el propio sí', !!own?.email);
expect('no se edita un perfil ajeno', await bruno('PATCH', `/profiles/${ana.id}`, { bio: 'x' }), 403);
expect('biografía de más de 150', await bruno('PATCH', `/profiles/${bruno.id}`, { bio: 'x'.repeat(151) }), 400);
const storage = (await bruno('POST', '/uploads/signed-url', { fileType: 'image/png', fileSize: 1 })).publicUrl.split('/media/')[0];
expect('foto de otro sitio', await bruno('PATCH', `/profiles/${bruno.id}`, { avatar_url: 'https://ejemplo.com/rastreo.png' }), 400);
expect('foto de la carpeta de otra persona', await bruno('PATCH', `/profiles/${bruno.id}`, { avatar_url: `${storage}/avatars/${ana.id}/a.webp` }), 400);
expect('foto de la carpeta propia', await bruno('PATCH', `/profiles/${bruno.id}`, { avatar_url: `${storage}/avatars/${bruno.id}/a.webp` }), 200);
sql(`update profiles set avatar_url = '${own.avatar_url}' where id = '${bruno.id}'`);
expect('no se manda el rol', await bruno('PATCH', `/profiles/${bruno.id}`, { role: 'sudo' }), 400);
expect('sí se guarda lo válido', await bruno('PATCH', `/profiles/${bruno.id}`, { bio: own.bio }), 200);

// Avance académico
const [s1, s2] = sql(`select id from career_subjects s where not exists (select 1 from user_subjects u where u.subject_id = s.id and u.user_id = '${diego.id}') limit 2`).split('\n');
expect('varias materias a la vez', await diego('PATCH', '/subjects/user', { statuses: { [s1]: 'REPROBADA', [s2]: 'APROBADA' } }), 200);
const progress = async who => Object.fromEntries((await who('GET', `/subjects/user?user_id=${diego.id}`)).user_subjects.map(s => [s.subject_id, s.status]));
const seen = await progress(bruno);
check('las reprobadas no las ve nadie más', !(s1 in seen) && seen[s2] === 'APROBADA', seen);
check('su dueño sí', (await progress(diego))[s1] === 'REPROBADA');
expect('estado inventado', await diego('PATCH', '/subjects/user', { subject_id: s1, status: 'X' }), 400);
await diego('PATCH', '/subjects/user', { statuses: { [s1]: 'NO_CURSADA', [s2]: 'NO_CURSADA' } });
check('se restablecen', !(s2 in await progress(diego)));

// Horarios
const block = await bruno('POST', '/schedules', { day_of_week: 5, start_time: '21:00', end_time: '21:30', subject_name: tag });
expect('agregar clase', block, 201);
await carla('DELETE', `/schedules/${block.schedule?.id}`);
check('no se borra una clase ajena', count(`user_schedule where subject_name = '${tag}'`) === 1);
expect('clase encimada', await bruno('POST', '/schedules', { day_of_week: 5, start_time: '21:15', end_time: '22:00', subject_name: 'Otra' }), 409);
await bruno('DELETE', `/schedules/${block.schedule?.id}`);
check('sí se borra la propia', count(`user_schedule where subject_name = '${tag}'`) === 0);

// Recursos
const resource = { title: 'Apuntes', resource_type: 'pdf', file_url: 'https://drive.google.com/x' };
expect('enlace con javascript:', await bruno('POST', '/resources', { ...resource, file_url: 'javascript:alert(1)' }), 400);
const shared = await bruno('POST', '/resources', resource);
expect('compartir recurso', shared, 201);
expect('no se borra un recurso ajeno', await carla('DELETE', `/resources/${shared.resource?.id}`), 403);
check('se encuentra con o sin acentos', (await carla('GET', '/resources?search=apúntes')).resources?.some(r => r.id === shared.resource?.id));
const injected = await carla('GET', `/resources?search=${encodeURIComponent('x",id.not.is.null,title.eq."')}`);
check('buscar no agrega filtros', injected.status === 200 && injected.resources.length === 0, injected);
expect('se borra el propio', await bruno('DELETE', `/resources/${shared.resource?.id}`), 200);

// Tutorías
const offer = await bruno('POST', '/tutoring', { subject_name: 'Cálculo de prueba', max_students: 2 });
expect('ofrecer tutoría', offer, 201);
const ask = { offer_id: offer.offer?.id, session_date: new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10), time_start: '10:00', time_end: '11:00' };
expect('pedir la propia', await bruno('POST', '/tutoring/sessions', ask), 400);
expect('pedir para un día pasado', await carla('POST', '/tutoring/sessions', { ...ask, session_date: '2020-01-01' }), 400);
expect('terminar antes de empezar', await carla('POST', '/tutoring/sessions', { ...ask, time_end: '09:00' }), 400);
const session = await carla('POST', '/tutoring/sessions', ask);
expect('pedir tutoría', session, 201);
expect('pedirla dos veces', await carla('POST', '/tutoring/sessions', ask), 409);
const sid = session.session?.id;
expect('quien aprende no confirma', await carla('PATCH', `/tutoring/sessions/${sid}`, { status: 'confirmed' }), 403);
expect('alguien ajeno no la toca', await diego('PATCH', `/tutoring/sessions/${sid}`, { status: 'cancelled' }), 404);
expect('confirmar', await bruno('PATCH', `/tutoring/sessions/${sid}`, { status: 'confirmed' }), 200);
expect('terminar antes del día', await bruno('PATCH', `/tutoring/sessions/${sid}`, { status: 'completed' }), 400);
expect('cancelar', await carla('PATCH', `/tutoring/sessions/${sid}`, { status: 'cancelled' }), 200);
expect('una cancelada no revive', await bruno('PATCH', `/tutoring/sessions/${sid}`, { status: 'confirmed' }), 409);
expect('no se quita la oferta ajena', await carla('DELETE', `/tutoring/${offer.offer?.id}`), 403);
expect('retirar oferta', await bruno('DELETE', `/tutoring/${offer.offer?.id}`), 200);
expect('ya no se puede pedir', await diego('POST', '/tutoring/sessions', ask), 404);

// Profesores
const { professors } = await bruno('GET', '/professors?limit=5');
check('la lista no trae correos', professors?.length > 0 && professors.every(p => !('email' in p)), professors);
const detail = await bruno('GET', `/professors/${professors[0].id}`);
check('las reseñas no dicen quién las escribió', detail.reviews.every(r => !('user_id' in r)));
expect('calificación fuera de rango', await bruno('POST', '/professors/reviews', { professor_id: professors[0].id, teaching_quality: 9, clarity: 5, student_treatment: 5, exam_difficulty: 5 }), 400);

// Publicaciones, comentarios y reportes
const post = (await bruno('POST', '/publications', { content: tag })).publication;
expect('no se edita la ajena', await carla('PATCH', `/publications/${post.id}`, { content: 'x' }), 403);
expect('no se borra la ajena', await carla('DELETE', `/publications/${post.id}`), 403);
expect('archivo que no existe', await bruno('POST', '/publications', { content: 'x', media: [{ key: 'posts/2026/12/nada.jpg', type: 'image' }] }), 400);
const comment = (await carla('POST', `/publications/${post.id}/comments`, { content: tag })).comment;
expect('reportar publicación', await carla('POST', '/reports', { report_type: 'publication', target_id: post.id, reason: 'Spam' }), 201);
expect('reportarla otra vez', await carla('POST', '/reports', { report_type: 'publication', target_id: post.id, reason: 'Spam' }), 409);
expect('reportar comentario', await bruno('POST', '/reports', { report_type: 'comment', target_id: comment.id, reason: 'Acoso' }), 201);
expect('reportar algo que no existe', await bruno('POST', '/reports', { report_type: 'user', target_id: NOWHERE, reason: 'x' }), 404);

// Archivos: el permiso solo sirve para lo que se declaró
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1]);
const upload = async (declared, sent) => {
    const permit = await bruno('POST', '/uploads/signed-url', { fileType: 'image/jpeg', fileSize: declared, folder: 'posts' });
    const { status } = await fetch(permit.signedUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: sent });
    return { status, key: permit.key };
};
const good = await upload(jpg.length, jpg);
check('se sube una foto', good.status === 200, good);
check('no se sube más de lo declarado', (await upload(10, Buffer.alloc(5000))).status >= 400);
const fake = Buffer.from('<html><script>alert(1)</script></html>');
const disguised = await upload(fake.length, fake);
expect('una página disfrazada de foto se rechaza', await bruno('POST', '/publications', { content: tag, media: [{ key: disguised.key, type: 'image' }] }), 400);
const withPhoto = await bruno('POST', '/publications', { content: tag, media: [{ key: good.key, type: 'image' }] });
expect('la foto real se publica', withPhoto, 201);
const visual = (await bruno('GET', '/publications?media=true&limit=50')).publications;
check('Reels y Explorar traen solo fotos y videos', visual.some(p => p.id === withPhoto.publication?.id) && !visual.some(p => p.id === post.id) && visual.every(p => p.image_url || p.media?.length));
await bruno('DELETE', `/publications/${withPhoto.publication?.id}`);

// Moderación y administración
for (const [method, path, body] of [['GET', '/admin/stats'], ['GET', '/admin/users'], ['PATCH', '/admin/users', { user_id: carla.id, role: 'sudo' }], ['GET', '/moderation/reports'], ['POST', `/moderation/users/${carla.id}/warn`, { category: 'spam', message: 'x' }], ['POST', `/moderation/publications/${post.id}/remove`, { category: 'otro' }], ['POST', '/admin/professors', { full_name: tag }]]) {
    expect(`${method} ${path.replace(/[0-9a-f-]{36}/, ':id')} es del equipo`, await bruno(method, path, body), 403);
}
expect('admin no cambia roles', await diego('PATCH', '/admin/users', { user_id: carla.id, role: 'admin' }), 403);
const mine = (await diego('GET', '/moderation/reports?limit=50')).reports.filter(r => [post.id, comment.id].includes(r.target_id));
check('el reporte muestra lo reportado', mine.length === 2 && mine.every(r => r.target?.text === tag), mine);
const logged = action => count(`moderation_actions where action_type = '${action}' and created_at >= '${started}'`);
expect('resolver un reporte', await diego('PATCH', `/moderation/reports/${mine[0]?.id}`, { status: 'resolved', resolution_note: 'prueba' }), 200);
expect('descartar un reporte', await diego('PATCH', `/moderation/reports/${mine[1]?.id}`, { status: 'dismissed' }), 200);
expect('suspender', await ana('PATCH', '/admin/users', { user_id: carla.id, is_banned: true }), 200);
check('queda en la bitácora', logged('ban_user') === 1);
expect('la cuenta suspendida pierde el acceso', await carla('GET', '/publications'), 401);
expect('su perfil deja de verse', await bruno('GET', `/profiles/${carla.id}`), 404);
check('sus comentarios dejan de verse', (await bruno('GET', `/publications/${post.id}/comments`)).comments?.length === 0);
expect('reactivar', await ana('PATCH', '/admin/users', { user_id: carla.id, is_banned: false }), 200);
expect('volver a reportar', await carla('POST', '/reports', { report_type: 'publication', target_id: post.id, reason: 'Spam' }), 201);
check('la red dice a quién sigo', (await bruno('GET', `/follows?type=following&user_id=${ana.id}`)).users?.every(u => typeof u.following === 'boolean'));
expect('admin quita la publicación', await diego('POST', `/moderation/publications/${post.id}/remove`, { category: 'otro' }), 200);
check('sus reportes quedan atendidos', count(`reports where target_id = '${post.id}' and status = 'pending'`) === 0);
check('también queda en la bitácora', logged('delete_publication') === 1);

// Catálogos y avisos desde el panel
const teacher = await ana('POST', '/admin/professors', { full_name: tag });
expect('alta de profesor', teacher, 201);
expect('sin nombre no se guarda', await ana('PATCH', '/admin/professors', { id: teacher.professor?.id, full_name: ' ' }), 400);
expect('reseñar', await bruno('POST', '/professors/reviews', { professor_id: teacher.professor?.id, teaching_quality: 1, clarity: 1, student_treatment: 1, exam_difficulty: 1, comment: tag }), 201);
const reviewId = sql(`select id from professor_reviews where comment = '${tag}'`);
expect('reportar una reseña', await carla('POST', '/reports', { report_type: 'review', target_id: reviewId, reason: 'Acoso' }), 201);
expect('retirar la reseña', await diego('POST', `/moderation/reviews/${reviewId}/remove`, { category: 'acoso' }), 200);
check('su reporte queda atendido y el promedio se recalcula', sql(`select r.status || p.total_reviews from reports r, professors p where r.target_id = '${reviewId}' and p.id = '${teacher.professor?.id}'`) === 'resolved0');
check('la bitácora no dice de quién era', sql(`select target_user_id is null from moderation_actions where target_content_id = '${reviewId}'`) === 't');
expect('baja de profesor', await ana('DELETE', `/admin/professors?id=${teacher.professor?.id}`), 200);
const career = sql('select id from careers limit 1');
expect('semestre fuera de rango', await ana('POST', '/admin/subjects', { career_id: career, name: tag, semester: 40 }), 400);
const subject = await ana('POST', '/admin/subjects', { career_id: career, name: tag, semester: 9, credits: 6 });
expect('alta de materia', subject, 201);
expect('baja de materia', await ana('DELETE', `/admin/subjects?id=${subject.subject?.id}`), 200);
expect('aviso a una cuenta', await ana('POST', '/admin/notifications', { message: tag, target_type: 'user', user_id: bruno.id }), 201);
check('el aviso queda en el historial', (await ana('GET', '/admin/notifications')).notices?.[0]?.reason === tag);

const guessed = await ana('GET', `/admin/users?search=${encodeURIComponent('x,role.eq.sudo')}`);
check('buscar cuentas no agrega filtros', guessed.status === 200 && guessed.users.length === 0, guessed);
check('buscar por correo', (await ana('GET', '/admin/users?search=bruno@')).users?.length === 1);
const { stats } = await ana('GET', '/admin/stats');
check('el conteo por rol cuadra', Object.values(stats.usersByRole).reduce((a, b) => a + b, 0) === stats.totalUsers, stats.usersByRole);
check('el ranking no incluye al equipo', (await bruno('GET', '/rankings')).rankings.every(r => ![ana.id, diego.id].includes(r.id)));

// Solo se borra lo que creó esta corrida
await new Promise(r => setTimeout(r, 800));
sql(`delete from reports where target_id in ('${post.id}', '${comment.id}', '${reviewId}');
     delete from moderation_actions where created_at >= '${started}';
     delete from notifications where created_at >= '${started}';
     delete from tutoring_sessions where id = '${sid}';
     delete from tutoring_offers where id = '${offer.offer?.id}';`);

console.log(failed ? `\n${failed} fallas` : '\nTodo en orden');
process.exit(failed ? 1 : 0);
