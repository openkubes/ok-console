#!/bin/sh
set -eu
OKAI_DB_PASSWORD="$(cat /run/lab/postgres-app)"
export OKAI_DB_PASSWORD
psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password OKAI_DB_PASSWORD
CREATE ROLE okai_app LOGIN PASSWORD :'app_password';
GRANT CONNECT ON DATABASE okai_lab TO okai_app;
GRANT USAGE ON SCHEMA ok_console TO okai_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ok_console TO okai_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console TO okai_app;
SQL
unset OKAI_DB_PASSWORD
{ printf '%s\n' 'hostnossl all all all reject'; cat "$PGDATA/pg_hba.conf"; } > "$PGDATA/pg_hba.conf.new"
mv "$PGDATA/pg_hba.conf.new" "$PGDATA/pg_hba.conf"
