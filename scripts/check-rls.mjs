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

// Escribir: nada, ni en la propia fila
for (const [column, value] of [['role', 'sudo'], ['reputation', 99999], ['is_banned', !before.is_banned], ['bio', 'cambio directo']]) {
    await bruno.from('profiles').update({ [column]: value }).eq('id', me);
    const { data: after } = await admin.from('profiles').select(column).eq('id', me).single();
    check(`no se cambia ${column} sin pasar por la API`, after[column] === before[column]);
    await admin.from('profiles').update({ [column]: before[column] }).eq('id', me);
}
const writes = {
    publications: { user_id: me, content: 'directo' },
    messages: { sender_id: me, receiver_id: ana.id, content: 'directo' },
    publication_comments: { user_id: me, content: 'directo' },
    follows: { follower_id: me, following_id: ana.id },
    reports: { reporter_id: me, report_type: 'user', target_id: ana.id, reason: 'directo' },
    notifications: { user_id: ana.id, type: 'system', content: 'directo' },
};
for (const [table, row] of Object.entries(writes)) {
    const { error } = await bruno.from(table).insert(row);
    check(`no se escribe en ${table} sin pasar por la API`, error?.code === '42501', error?.code ?? 'se insertó');
}

// Leer: ninguna tabla ni vista, con o sin sesión, salvo lo que se escucha en vivo
const LIVE = ['messages', 'notifications'];
const spec = await (await fetch(`${url}/rest/v1/`, { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` } })).json();
const tables = Object.keys(spec.definitions);
check('se revisan todas las tablas', tables.length > 20, `${tables.length}`);
for (const table of tables) {
    const [asAnon, asUser] = await Promise.all([anon.from(table).select('*').limit(1), bruno.from(table).select('*').limit(1)]);
    check(`${table} no se lee sin sesión`, asAnon.error?.code === '42501');
    if (!LIVE.includes(table)) check(`${table} no se lee con sesión`, asUser.error?.code === '42501');
}
const { data: messages, error: messagesError } = await bruno.from('messages').select('sender_id, receiver_id');
check('solo se escuchan los mensajes propios', !messagesError && messages.length > 0 && messages.every(m => [m.sender_id, m.receiver_id].includes(me)), messagesError?.message);
const { data: notices, error: noticesError } = await bruno.from('notifications').select('user_id');
check('solo se escuchan los avisos propios', !noticesError && notices.every(n => n.user_id === me), noticesError?.message);
const { error: rpcError } = await bruno.rpc('get_conversations', { p_user: ana.id });
check('no se piden conversaciones ajenas', !!rpcError);

console.log(failed ? `\n${failed} fallas` : '\nTodo en orden');
process.exit(failed ? 1 : 0);
