#!/usr/bin/env bash
# Levanta la base local, aplica todas las migraciones en orden y siembra datos de prueba.
#   npm run db:local          -> arranca; aplica y siembra solo si la base está vacía
#   npm run db:local -- reset -> borra la base LOCAL y la vuelve a crear
set -euo pipefail
cd "$(dirname "$0")/.."

SB="npx --yes supabase@2.121.0"
DB=supabase_db_potronet
MARK="# Generado por scripts/local-db.sh de PotroNET-API"

$SB start >/dev/null 2>&1 || $SB start >/dev/null
if [ "${1:-}" = "reset" ]; then
    $SB db reset --local >/dev/null 2>&1
fi

# Llaves de la instancia local (no son secretos de producción).
eval "$($SB status -o env 2>/dev/null | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY|S3_PROTOCOL_ACCESS_KEY_ID|S3_PROTOCOL_ACCESS_KEY_SECRET)=')"

# Nunca pisa un .env.local escrito a mano.
write_env() {
    if [ -f "$1" ] && ! head -1 "$1" | grep -qF "$MARK"; then
        echo "Ya existe $1 y no lo generó este script; no se toca." >&2
        exit 1
    fi
    { echo "$MARK. En desarrollo tiene prioridad sobre .env"; cat; } > "$1"
}

write_env .env.local <<ENV
SUPABASE_URL=$API_URL
SUPABASE_ANON_KEY=$ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY
FRONTEND_URL=http://localhost:5173
ADMIN_URL=http://localhost:5174
R2_ENDPOINT=$API_URL/storage/v1/s3
R2_REGION=local
R2_ACCESS_KEY_ID=$S3_PROTOCOL_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY=$S3_PROTOCOL_ACCESS_KEY_SECRET
R2_BUCKET_NAME=media
R2_PUBLIC_URL=$API_URL/storage/v1/object/public/media
ENV
for app in ../PotroNET ../PotroNET-Admin; do
    [ -d "$app" ] || continue
    write_env "$app/.env.local" <<ENV
VITE_SUPABASE_URL=$API_URL
VITE_SUPABASE_ANON_KEY=$ANON_KEY
VITE_API_URL=http://localhost:3000/api
ENV
done

run_sql() { docker exec -i "$DB" psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }

if [ -z "$(run_sql -tAc "select to_regclass('public.profiles')")" ]; then
    for f in supabase/migrations/*.sql; do
        echo "  -> $(basename "$f")"
        PGOPTIONS='' run_sql -1 -c 'set client_min_messages = warning' -f - < "$f"
    done
    run_sql -c "insert into storage.buckets (id, name, public) values ('media', 'media', true) on conflict do nothing"
    run_sql -c "notify pgrst, 'reload schema'"
    sleep 1
    node scripts/seed-local.mjs
fi
echo "Base local lista."
