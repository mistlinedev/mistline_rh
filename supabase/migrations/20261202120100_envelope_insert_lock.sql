-- Audit F-12, step 2 of 2. Apply only after the site's Pages Function for /api/envelopes is live
-- and has stored at least one row through public.upload_envelope.
--
-- From here on the anon key can no longer insert into the envelope table directly. Uploads go
-- through public.upload_envelope, which only the Function can call with its token. Reads are
-- unchanged: the agent keeps reading with the service role key, which bypasses row level security.
--
-- Rollback, should the Function fail after this step:
--   grant insert (chain_id, escrow, owner, commitment, envelope) on public.order_envelopes to anon, authenticated
--   create policy "anyone can upload a ciphertext" on public.order_envelopes
--     for insert to anon, authenticated with check (true)

drop policy if exists "anyone can upload a ciphertext" on public.order_envelopes;
revoke insert on public.order_envelopes from anon, authenticated;
