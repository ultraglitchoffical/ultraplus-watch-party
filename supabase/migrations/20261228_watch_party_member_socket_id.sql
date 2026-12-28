-- Keep the persisted member record aligned with SupabaseRepository cleanup/disconnect updates.
-- Socket IDs are ephemeral connection identifiers and must be cleared on disconnect/expiry.
ALTER TABLE public.watch_party_members
  ADD COLUMN IF NOT EXISTS socket_id text;

COMMENT ON COLUMN public.watch_party_members.socket_id IS
  'Current ephemeral Socket.IO connection identifier for this participant; cleared when disconnected or room expires.';

NOTIFY pgrst, 'reload schema';
