-- The parts of a Supabase project the migrations rely on, for the local test database only:
-- the API roles, the login role PostgREST switches from, and the default grants a project gives
-- the API roles on new functions (the migrations must revoke them where it matters).
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit password 'authenticator';
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
