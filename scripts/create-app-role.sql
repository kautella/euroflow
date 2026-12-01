\getenv app_password APP_DB_PASSWORD
SELECT 'CREATE ROLE euroflow_app'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'euroflow_app')
\gexec
ALTER ROLE euroflow_app LOGIN PASSWORD :'app_password';
