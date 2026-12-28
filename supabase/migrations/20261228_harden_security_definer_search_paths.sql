-- Harden SECURITY DEFINER search paths: pg_catalog first, application schema second.
ALTER FUNCTION public.cleanup_inactive_watch_parties(integer, integer, text, uuid, text)
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.sync_emoji_pack_favorites_count()
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.sync_emoji_pack_installs_count()
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.sync_soundboard_favorites_count()
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.wp_is_admin()
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.wp_is_party_banned(uuid)
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.wp_is_party_host(uuid)
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.wp_is_party_member(uuid)
  SET search_path = pg_catalog, public;
ALTER FUNCTION public.wp_is_party_public(uuid)
  SET search_path = pg_catalog, public;

NOTIFY pgrst, 'reload schema';
