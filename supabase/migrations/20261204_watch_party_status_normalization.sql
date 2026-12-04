-- Normalize Watch Party status predicates for the lowercase database status contract.
-- Safe to apply after 2026_watch_party_supabase_integration.sql.

DROP INDEX IF EXISTS public.uq_watch_parties_active_room_code;
CREATE UNIQUE INDEX uq_watch_parties_active_room_code
  ON public.watch_parties (UPPER(room_code))
  WHERE room_code IS NOT NULL
    AND COALESCE(status, 'active') <> 'ended';

CREATE OR REPLACE FUNCTION public.wp_is_party_public(target_party_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.watch_parties wp
    WHERE wp.id = target_party_id
      AND wp.is_private = FALSE
      AND COALESCE(wp.status, 'active') <> 'ended'
  );
$$;

REVOKE ALL ON FUNCTION public.wp_is_party_public(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wp_is_party_public(UUID) TO anon, authenticated, service_role;

DROP POLICY IF EXISTS "wp_parties_select" ON public.watch_parties;
CREATE POLICY "wp_parties_select" ON public.watch_parties
  FOR SELECT
  USING (
    (is_private = FALSE AND COALESCE(status, 'active') <> 'ended')
    OR (auth.uid() IS NOT NULL AND host_id = auth.uid())
    OR (public.wp_is_party_member(id) AND NOT public.wp_is_party_banned(id))
    OR public.wp_is_admin()
  );
