// Pruebas de permisos contra la base LOCAL usando solo la llave pública (anon),
// es decir, lo mismo que puede hacer cualquiera desde el navegador.
//   node scripts/check-rls.mjs
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

dotenv.config({ path: fileURLToPath(new URL('../.env.local', import.meta.url)), quiet: true });
const url = process.env.SUPABASE_URL ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(url)) {
    console.error('check-rls solo corre contra Supabase local.');
    process.exit(1);
}
const opts = { auth: { persistSession: false } };
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY, opts);
const anon = createClient(url, process.env.SUPABASE_ANON_KEY, opts);
const bruno = createClient(url, process.env.SUPABASE_ANON_KEY, opts);
const { data: login, error: loginError } = await bruno.auth.signInWithPassword({
    email: 'bruno@potros.itson.edu.mx', password: 'Potro12345',
});
if (loginError) throw loginError;
const me = login.user.id;
const { data: before } = await admin.from('profiles').select('*').eq('id', me).single();
const { data: ana } = await admin.from('profiles').select('id').eq('email', 'ana@potros.itson.edu.mx').single();

let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'OK   ' : 'FALLA'} ${name}${detail ? ` (${detail})` : ''}`);
};

// Escalada de privilegios sobre la propia fila
for (const [column, value] of [['role', 'sudo'], ['reputation', 99999], ['is_banned', !before.is_banned], ['followers_count', 5000]]) {
    await bruno.from('profiles').update({ [column]: value }).eq('id', me);
    const { data: after } = await admin.from('profiles').select(column).eq('id', me).single();
    check(`un usuario no puede cambiar su ${column}`, after[column] === before[column]);
    await admin.from('profiles').update({ [column]: before[column] }).eq('id', me);
}
const { error: bioError } = await bruno.from('profiles').update({ bio: before.bio }).eq('id', me);
check('un usuario sí puede editar su bio', !bioError, bioError?.message);

// Datos personales
const { data: emails } = await anon.from('profiles').select('email').limit(5);
check('sin sesión no se leen correos', !emails?.length);
const { data: emailsAuth } = await bruno.from('profiles').select('email').neq('id', me).limit(5);
check('con sesión no se leen correos ajenos', !emailsAuth?.length);
const { data: reviewers } = await bruno.from('professor_reviews').select('user_id').limit(5);
check('las reseñas de profesores son anónimas', !reviewers?.length);
const { data: subjects, error: subjectsError } = await anon.from('user_subjects').select('status').limit(1);
check('sin sesión no se lee el avance académico', !!subjectsError || !subjects?.length);

// Contadores e integridad de contenido
const { data: pub } = await admin.from('publications').select('id, likes_count').eq('user_id', me).limit(1).single();
await bruno.from('publications').update({ likes_count: 9999 }).eq('id', pub.id);
const { data: pubAfter } = await admin.from('publications').select('likes_count').eq('id', pub.id).single();
check('un usuario no puede inflar sus likes', pubAfter.likes_count === pub.likes_count);
await admin.from('publications').update({ likes_count: pub.likes_count }).eq('id', pub.id);

// Mensajes: quien recibe no puede reescribir lo que le mandaron
const { data: msg } = await admin.from('messages').select('id, content').eq('receiver_id', me).limit(1).single();
await bruno.from('messages').update({ content: 'alterado' }).eq('id', msg.id);
const { data: msgAfter } = await admin.from('messages').select('content').eq('id', msg.id).single();
check('no se puede alterar un mensaje recibido', msgAfter.content === msg.content);
await admin.from('messages').update({ content: msg.content }).eq('id', msg.id);

// Historias: nada directo, todo por la API
const { data: stories } = await bruno.from('stories').select('id').limit(1);
check('las historias no se leen sin pasar por la API', !stories?.length);

// Lo legítimo debe seguir funcionando
const { data: names, error: namesError } = await bruno.from('profiles').select('id, full_name, avatar_url').limit(3);
check('sí se leen nombre y foto', !namesError && names.length > 0, namesError?.message);
const { error: readError } = await bruno.from('messages').update({ is_read: true }).eq('receiver_id', me);
check('sí se marca un mensaje como leído', !readError, readError?.message);
const { error: likeError } = await bruno.from('publication_likes').select('user_id').limit(1);
check('sí se leen likes', !likeError, likeError?.message);
const { error: followError } = await bruno.from('follows').select('id').eq('following_id', ana.id).limit(1);
check('sí se leen seguimientos', !followError, followError?.message);

console.log(failed ? `\n${failed} fallas` : '\nTodo en orden');
process.exit(failed ? 1 : 0);
