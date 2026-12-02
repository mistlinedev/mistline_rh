-- Veilstop order ciphertexts. The browser uploads one row per order leg before createOrder, keyed
-- by the leg's commitment. Rows are not unique per commitment, on purpose: anyone can insert junk
-- under someone else's commitment, so a unique key would let them block the real upload. The
-- agent tries every row and keeps the one that decrypts and hashes to the onchain commitment.

create table public.order_envelopes (
  id bigint generated always as identity primary key,
  chain_id integer not null,
  escrow text not null check (escrow ~ '^0x[0-9a-f]{40}$'),
  owner text not null check (owner ~ '^0x[0-9a-f]{40}$'),
  commitment text not null check (commitment ~ '^0x[0-9a-f]{64}$'),
  envelope jsonb not null check (
    jsonb_typeof(envelope) = 'object'
    and envelope ->> 'v' = '1'
    and envelope ->> 'enc' ~ '^0x[0-9a-f]+$'
    and envelope ->> 'ct' ~ '^0x[0-9a-f]+$'
    and pg_column_size(envelope) <= 4096
  ),
  created_at timestamptz not null default now()
);

create index order_envelopes_lookup on public.order_envelopes (chain_id, escrow, commitment);

alter table public.order_envelopes enable row level security;

-- Browsers (anon key) may insert and nothing else. There is no select policy, so only the
-- service role, which bypasses row level security, can read. The agent reads with that key.
revoke all on public.order_envelopes from anon, authenticated;
grant insert (chain_id, escrow, owner, commitment, envelope) on public.order_envelopes to anon, authenticated;
-- The project does not grant API roles access to new tables automatically, so the agent's role
-- gets an explicit read grant.
grant select on public.order_envelopes to service_role;

create policy "anyone can upload a ciphertext"
  on public.order_envelopes
  for insert
  to anon, authenticated
  with check (true);
