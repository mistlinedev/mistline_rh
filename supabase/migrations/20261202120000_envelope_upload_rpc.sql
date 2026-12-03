-- Audit F-12, step 1 of 2 (additive, safe to apply while browsers still insert directly).
--
-- Envelope uploads move behind the site's Pages Function (web/functions/api/envelopes.js), which
-- calls public.upload_envelope with a token only the Function holds. The function checks the token,
-- counts the upload against a limit per network (a keyed hash of the IP, never the IP itself) and per
-- owner address on that network (a keyed hash of chain, owner and network, so nobody can spend
-- another network's allowance for an address), then inserts the row. Step 2 (20261202120100_envelope_insert_lock.sql) takes the
-- direct insert away from the anon key, and is applied only once the Function is live. Database
-- functions first, then the Function and the new bundle, then the lock.
--
-- The same token also lets the copilot proxy count chats in one place (public.edge_rate_hit), and a
-- second token lets the VPS prune rows whose commitment is in no order on chain
-- (public.envelope_prune_candidates, public.envelope_prune, public.envelope_prune_escrows).
-- The keyed hashes are made in the Function under a separate secret (EDGE_HMAC_KEY) that never
-- reaches the database.
--
-- Tokens are stored as SHA-256 digests in a schema the API does not expose. Set them in the SQL
-- editor with the digest only, never the token:
--   insert into veilstop_private.edge_tokens (purpose, token_sha256)
--   values ('edge', decode('<sha256 hex of the token>', 'hex'))
--   on conflict (purpose) do update set token_sha256 = excluded.token_sha256, created_at = now()

create schema if not exists veilstop_private;
revoke all on schema veilstop_private from public;

create table veilstop_private.edge_tokens (
  purpose text primary key check (purpose in ('edge', 'prune')),
  token_sha256 bytea not null check (length(token_sha256) = 32),
  created_at timestamptz not null default now()
);

-- Fixed windows. A hit on a full window is refused and not counted, so the counter stops at the
-- limit and the next window starts clean.
create table veilstop_private.rate_limits (
  scope text primary key,
  max_hits integer not null check (max_hits > 0),
  window_seconds integer not null check (window_seconds between 10 and 86400)
);

insert into veilstop_private.rate_limits (scope, max_hits, window_seconds) values
  ('upload_ip', 30, 3600),
  ('upload_owner', 20, 3600),
  ('copilot_chat', 30, 600);

create table veilstop_private.rate_hits (
  scope text not null,
  bucket text not null,
  window_start timestamptz not null,
  hits integer not null,
  primary key (scope, bucket, window_start)
);

revoke all on all tables in schema veilstop_private from public;

-- Prune candidates are read per escrow in id order.
create index if not exists order_envelopes_prune on public.order_envelopes (chain_id, escrow, id);

-- True when p_token hashes to the stored digest for p_purpose. Tokens shorter than 32 characters
-- are refused outright.
create function veilstop_private.token_ok(p_purpose text, p_token text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(length(p_token) >= 32, false) and exists (
    select 1
    from veilstop_private.edge_tokens t
    where t.purpose = p_purpose
      and t.token_sha256 = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'))
  );
$$;

-- True when the current window of (scope, bucket) is already full. Unknown scopes raise.
create function veilstop_private.is_full(p_scope text, p_bucket text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  lim veilstop_private.rate_limits;
  n integer;
begin
  select * into lim from veilstop_private.rate_limits where scope = p_scope;
  if not found then
    raise exception 'unknown rate limit scope %', p_scope;
  end if;
  select h.hits into n
  from veilstop_private.rate_hits h
  where h.scope = p_scope
    and h.bucket = p_bucket
    and h.window_start = pg_catalog.to_timestamp(
      pg_catalog.floor(extract(epoch from pg_catalog.now()) / lim.window_seconds) * lim.window_seconds
    );
  return coalesce(n, 0) >= lim.max_hits;
end;
$$;

-- Counts one hit for (scope, bucket) in the current window unless the window is already full, and
-- answers true (limited) when it was full. A refused hit is not counted. About one call in a hundred
-- also drops windows older than two days, so the table stays small without the prune. Unknown
-- scopes raise.
create function veilstop_private.hit(p_scope text, p_bucket text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  lim veilstop_private.rate_limits;
  win timestamptz;
  n integer;
begin
  select * into lim from veilstop_private.rate_limits where scope = p_scope;
  if not found then
    raise exception 'unknown rate limit scope %', p_scope;
  end if;
  if pg_catalog.random() < 0.01 then
    delete from veilstop_private.rate_hits where window_start < pg_catalog.now() - interval '2 days';
  end if;
  win := pg_catalog.to_timestamp(
    pg_catalog.floor(extract(epoch from pg_catalog.now()) / lim.window_seconds) * lim.window_seconds
  );
  insert into veilstop_private.rate_hits as h (scope, bucket, window_start, hits)
  values (p_scope, p_bucket, win, 1)
  on conflict (scope, bucket, window_start) do update set hits = h.hits + 1
    where h.hits < lim.max_hits
  returning h.hits into n;
  return n is null;
end;
$$;

-- Called by the Pages Function only (it holds the edge token). p_ip_bucket is an HMAC of the
-- caller's network and p_owner_bucket an HMAC of chain id, owner and network, both computed in the
-- Function under EDGE_HMAC_KEY, 64 lowercase hex characters each. The owner limit is keyed by the
-- owner bucket, never by the claimed address alone, so one network cannot use up another network's
-- allowance for an address. Both windows are checked before either is counted, so an upload refused
-- by one limit spends nothing from the other. Answers 'ok', 'rate_limited', 'forbidden' or
-- 'bad_request'. The table's check constraints still apply, a row that breaks one raises and
-- nothing is counted.
create function public.upload_envelope(
  p_token text,
  p_ip_bucket text,
  p_owner_bucket text,
  p_chain_id integer,
  p_escrow text,
  p_owner text,
  p_commitment text,
  p_envelope jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not veilstop_private.token_ok('edge', p_token) then
    return 'forbidden';
  end if;
  if p_ip_bucket is null or p_ip_bucket !~ '^[0-9a-f]{64}$'
     or p_owner_bucket is null or p_owner_bucket !~ '^[0-9a-f]{64}$'
     or p_owner is null or p_owner !~ '^0x[0-9a-f]{40}$' then
    return 'bad_request';
  end if;
  if veilstop_private.is_full('upload_ip', p_ip_bucket) or veilstop_private.is_full('upload_owner', p_owner_bucket) then
    return 'rate_limited';
  end if;
  if veilstop_private.hit('upload_ip', p_ip_bucket) or veilstop_private.hit('upload_owner', p_owner_bucket) then
    return 'rate_limited';
  end if;
  insert into public.order_envelopes (chain_id, escrow, owner, commitment, envelope)
  values (p_chain_id, p_escrow, p_owner, p_commitment, p_envelope);
  return 'ok';
end;
$$;

-- A global counter for the copilot proxy, so the limit no longer depends on which edge isolate
-- answers. Only scopes named copilot_* are accepted. Answers 'ok', 'rate_limited', 'forbidden' or
-- 'bad_request'.
create function public.edge_rate_hit(p_token text, p_scope text, p_bucket text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not veilstop_private.token_ok('edge', p_token) then
    return 'forbidden';
  end if;
  if p_scope is null or p_scope !~ '^copilot_[a-z_]{1,32}$'
     or not exists (select 1 from veilstop_private.rate_limits where scope = p_scope)
     or p_bucket is null or p_bucket !~ '^[0-9a-f]{64}$' then
    return 'bad_request';
  end if;
  if veilstop_private.hit(p_scope, p_bucket) then
    return 'rate_limited';
  end if;
  return 'ok';
end;
$$;

-- Rows on one escrow older than p_min_age_seconds (at least one hour), after p_after_id, in id
-- order, at most 1,000. Only ids and commitments, never the ciphertext.
create function public.envelope_prune_candidates(
  p_token text,
  p_chain_id integer,
  p_escrow text,
  p_min_age_seconds integer,
  p_after_id bigint,
  p_limit integer
)
returns table (id bigint, commitment text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not veilstop_private.token_ok('prune', p_token) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
    select e.id, e.commitment
    from public.order_envelopes e
    where e.chain_id = p_chain_id
      and e.escrow = p_escrow
      and e.id > coalesce(p_after_id, 0)
      and e.created_at < pg_catalog.now() - pg_catalog.make_interval(secs => greatest(coalesce(p_min_age_seconds, 0), 3600))
    order by e.id
    limit least(greatest(coalesce(p_limit, 0), 1), 1000);
end;
$$;

-- Deletes the listed rows of one escrow, only those older than p_min_age_seconds (at least one
-- hour), at most 1,000 ids a call. Also drops rate limit windows older than two days. Answers the
-- number of envelope rows deleted.
create function public.envelope_prune(
  p_token text,
  p_chain_id integer,
  p_escrow text,
  p_ids bigint[],
  p_min_age_seconds integer
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if not veilstop_private.token_ok('prune', p_token) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(pg_catalog.cardinality(p_ids), 0) > 1000 then
    raise exception 'at most 1000 ids a call' using errcode = '22023';
  end if;
  delete from public.order_envelopes e
  where e.chain_id = p_chain_id
    and e.escrow = p_escrow
    and e.id = any (coalesce(p_ids, '{}'))
    and e.created_at < pg_catalog.now() - pg_catalog.make_interval(secs => greatest(coalesce(p_min_age_seconds, 0), 3600));
  get diagnostics n = row_count;
  delete from veilstop_private.rate_hits where window_start < pg_catalog.now() - interval '2 days';
  return n;
end;
$$;

-- Every escrow on p_chain_id with rows older than p_min_age_seconds (at least one hour), with the
-- number of such rows. The VPS script uses it to find rows under escrows the deployment does not
-- name, then checks each of those escrows on chain and deletes through envelope_prune, the same
-- way as for the deployment's own escrow. Rows on other chains are never listed.
create function public.envelope_prune_escrows(
  p_token text,
  p_chain_id integer,
  p_min_age_seconds integer
)
returns table (escrow text, row_count bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not veilstop_private.token_ok('prune', p_token) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
    select e.escrow, pg_catalog.count(*)
    from public.order_envelopes e
    where e.chain_id = p_chain_id
      and e.created_at < pg_catalog.now() - pg_catalog.make_interval(secs => greatest(coalesce(p_min_age_seconds, 0), 3600))
    group by e.escrow
    order by e.escrow;
end;
$$;

-- Functions are executable by PUBLIC by default and the project grants new functions to the API
-- roles. Only the token-gated entry points stay callable, and only by the anon key.
revoke all on all functions in schema veilstop_private from public, anon, authenticated, service_role;
revoke all on function public.upload_envelope(text, text, text, integer, text, text, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.edge_rate_hit(text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.envelope_prune_candidates(text, integer, text, integer, bigint, integer) from public, anon, authenticated, service_role;
revoke all on function public.envelope_prune(text, integer, text, bigint[], integer) from public, anon, authenticated, service_role;
revoke all on function public.envelope_prune_escrows(text, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.upload_envelope(text, text, text, integer, text, text, text, jsonb) to anon;
grant execute on function public.edge_rate_hit(text, text, text) to anon;
grant execute on function public.envelope_prune_candidates(text, integer, text, integer, bigint, integer) to anon;
grant execute on function public.envelope_prune(text, integer, text, bigint[], integer) to anon;
grant execute on function public.envelope_prune_escrows(text, integer, integer) to anon;
