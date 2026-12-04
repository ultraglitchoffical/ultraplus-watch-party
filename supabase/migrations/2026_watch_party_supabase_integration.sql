-- ULTRA+ Watch Party — Safe Additive Supabase Schema, Transactional RPC & Non-Recursive RLS Migration
-- Target: Existing Supabase PostgreSQL tables:
--   public.watch_parties
--   public.watch_party_members
--   public.watch_party_messages
--   public.watch_party_invitations
--   public.watch_party_bans
--   public.watch_party_reports
--   public.watch_party_sessions
--
-- IMPORTANT: Preserves all existing tables and rows. Idempotent (safe to re-run).

-- ============================================================================
-- 1. ADDITIVE SCHEMA ALIGNMENT (ALL 7 WATCH PARTY TABLES)
-- ============================================================================

-- 1A. public.watch_parties
ALTER TABLE public.watch_parties ALTER COLUMN host_id DROP NOT NULL;

ALTER TABLE public.watch_parties
  ADD COLUMN IF NOT EXISTS party_name TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS password_hash TEXT,
  ADD COLUMN IF NOT EXISTS selected_server TEXT DEFAULT 'vidzen',
  ADD COLUMN IF NOT EXISTS host_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS host_profile_id TEXT,
  ADD COLUMN IF NOT EXISTS host_name TEXT,
  ADD COLUMN IF NOT EXISTS host_avatar TEXT,
  ADD COLUMN IF NOT EXISTS host_is_guest BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS effective_max_age_band TEXT,
  ADD COLUMN IF NOT EXISTS content_snapshot JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS playback_state JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS queue JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS activity_log JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS scheduled_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_watch_parties_active_room_code
  ON public.watch_parties (UPPER(room_code))
  WHERE room_code IS NOT NULL AND COALESCE(status, 'OPEN') NOT IN ('ENDED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_watch_parties_directory
  ON public.watch_parties (is_private, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_watch_parties_host_id
  ON public.watch_parties (host_id)
  WHERE host_id IS NOT NULL;

-- 1B. public.watch_party_members
ALTER TABLE public.watch_party_members ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.watch_party_members
  ADD COLUMN IF NOT EXISTS participant_id TEXT,
  ADD COLUMN IF NOT EXISTS profile_id TEXT,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS avatar TEXT,
  ADD COLUMN IF NOT EXISTS is_host BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_co_host BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_guest BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'connected',
  ADD COLUMN IF NOT EXISTS is_muted BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_camera_on BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS mic_allowed_by_host BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS camera_allowed_by_host BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS max_age_band TEXT,
  ADD COLUMN IF NOT EXISTS rating_region TEXT,
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_watch_party_members_party_participant
  ON public.watch_party_members (party_id, participant_id)
  WHERE participant_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_watch_party_members_party_user
  ON public.watch_party_members (party_id, user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_watch_party_members_party_status
  ON public.watch_party_members (party_id, status);

-- 1C. public.watch_party_messages
ALTER TABLE public.watch_party_messages ALTER COLUMN sender_id DROP NOT NULL;

ALTER TABLE public.watch_party_messages
  ADD COLUMN IF NOT EXISTS participant_id TEXT,
  ADD COLUMN IF NOT EXISTS profile_id TEXT,
  ADD COLUMN IF NOT EXISTS sender_avatar TEXT,
  ADD COLUMN IF NOT EXISTS is_host BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_co_host BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_guest BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS message_type TEXT DEFAULT 'chat',
  ADD COLUMN IF NOT EXISTS is_spoiler BOOLEAN DEFAULT FALSE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_watch_party_messages_length'
  ) THEN
    ALTER TABLE public.watch_party_messages
      ADD CONSTRAINT chk_watch_party_messages_length
      CHECK (char_length(message) <= 500) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_watch_party_messages_party_created
  ON public.watch_party_messages (party_id, created_at ASC);

-- 1D. public.watch_party_invitations
ALTER TABLE public.watch_party_invitations ALTER COLUMN invited_by DROP NOT NULL;
ALTER TABLE public.watch_party_invitations ALTER COLUMN invite_token DROP NOT NULL;

ALTER TABLE public.watch_party_invitations
  ADD COLUMN IF NOT EXISTS inviter_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS invited_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS invited_profile_id TEXT,
  ADD COLUMN IF NOT EXISTS invited_email TEXT,
  ADD COLUMN IF NOT EXISTS invite_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS invite_token_prefix TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'participant',
  ADD COLUMN IF NOT EXISTS max_uses INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS uses_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS accepted_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_watch_party_invitations_token_hash
  ON public.watch_party_invitations (invite_token_hash)
  WHERE invite_token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_watch_party_invitations_party_status
  ON public.watch_party_invitations (party_id, status);

-- 1E. public.watch_party_bans
ALTER TABLE public.watch_party_bans ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.watch_party_bans ALTER COLUMN banned_by DROP NOT NULL;

ALTER TABLE public.watch_party_bans
  ADD COLUMN IF NOT EXISTS participant_id TEXT,
  ADD COLUMN IF NOT EXISTS profile_id TEXT,
  ADD COLUMN IF NOT EXISTS banned_by_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS lifted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lifted_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_watch_party_bans_active_participant
  ON public.watch_party_bans (party_id, participant_id)
  WHERE COALESCE(is_active, TRUE) = TRUE AND participant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_watch_party_bans_party_active
  ON public.watch_party_bans (party_id, is_active);

-- 1F. public.watch_party_reports
ALTER TABLE public.watch_party_reports ALTER COLUMN reported_user_id DROP NOT NULL;
ALTER TABLE public.watch_party_reports ALTER COLUMN reporter_id DROP NOT NULL;

ALTER TABLE public.watch_party_reports
  ADD COLUMN IF NOT EXISTS reported_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS reported_profile_id TEXT,
  ADD COLUMN IF NOT EXISTS reported_name TEXT,
  ADD COLUMN IF NOT EXISTS reported_message_id UUID,
  ADD COLUMN IF NOT EXISTS reporter_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS reporter_profile_id TEXT,
  ADD COLUMN IF NOT EXISTS reporter_name TEXT,
  ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'behavior',
  ADD COLUMN IF NOT EXISTS resolved_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolution_notes TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_watch_party_reports_party_status
  ON public.watch_party_reports (party_id, status, created_at DESC);

-- 1G. public.watch_party_sessions
ALTER TABLE public.watch_party_sessions
  ADD COLUMN IF NOT EXISTS participant_id TEXT,
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS profile_id TEXT,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS is_guest BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'participant',
  ADD COLUMN IF NOT EXISTS session_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS socket_id TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_watch_party_sessions_active_participant
  ON public.watch_party_sessions (party_id, participant_id)
  WHERE COALESCE(status, 'active') = 'active' AND participant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_watch_party_sessions_party_status
  ON public.watch_party_sessions (party_id, status);

-- ============================================================================
-- 2. NON-RECURSIVE SECURITY DEFINER RLS HELPER FUNCTIONS
--    All helpers inspect auth.uid() internally so callers cannot probe other users.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.wp_is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE((auth.jwt() ->> 'email') = 'victoradesina418@gmail.com', FALSE);
$$;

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
      AND COALESCE(wp.status, 'OPEN') NOT IN ('ENDED', 'CANCELLED')
  );
$$;

CREATE OR REPLACE FUNCTION public.wp_is_party_host(target_party_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    EXISTS (
      SELECT 1
      FROM public.watch_parties wp
      WHERE wp.id = target_party_id
        AND wp.host_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1
      FROM public.watch_party_members m
      WHERE m.party_id = target_party_id
        AND m.user_id = auth.uid()
        AND (COALESCE(m.is_host, FALSE) = TRUE OR m.role IN ('host', 'cohost'))
        AND m.left_at IS NULL
        AND COALESCE(m.status, 'connected') <> 'kicked'
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.wp_is_party_member(target_party_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.watch_party_members m
    WHERE m.party_id = target_party_id
      AND m.user_id = auth.uid()
      AND m.left_at IS NULL
      AND COALESCE(m.status, 'connected') NOT IN ('kicked', 'banned', 'rejected')
  );
$$;

CREATE OR REPLACE FUNCTION public.wp_is_party_banned(target_party_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.watch_party_bans b
    WHERE b.party_id = target_party_id
      AND b.user_id = auth.uid()
      AND COALESCE(b.is_active, TRUE) = TRUE
      AND (b.expires_at IS NULL OR b.expires_at > NOW())
  );
$$;

REVOKE ALL ON FUNCTION public.wp_is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wp_is_admin() TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.wp_is_party_public(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wp_is_party_public(UUID) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.wp_is_party_host(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wp_is_party_host(UUID) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.wp_is_party_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wp_is_party_member(UUID) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.wp_is_party_banned(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wp_is_party_banned(UUID) TO anon, authenticated, service_role;

-- ============================================================================
-- 3. TRANSACTIONAL ATOMIC ROOM CREATION RPC (SERVICE ROLE BACKEND ONLY)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.create_watch_party_with_host(
  p_party_id UUID,
  p_room_code TEXT,
  p_title TEXT,
  p_party_name TEXT,
  p_host_user_id UUID,
  p_host_participant_id TEXT,
  p_host_profile_id TEXT,
  p_host_name TEXT,
  p_host_avatar TEXT,
  p_host_is_guest BOOLEAN,
  p_media_id TEXT,
  p_media_type TEXT,
  p_is_private BOOLEAN,
  p_status TEXT,
  p_max_participants INTEGER,
  p_password_hash TEXT,
  p_selected_server TEXT,
  p_effective_max_age_band TEXT,
  p_rating_region TEXT,
  p_content_snapshot JSONB,
  p_settings JSONB,
  p_playback_state JSONB,
  p_activity_log JSONB,
  p_expires_at TIMESTAMPTZ,
  p_system_message_id UUID,
  p_system_message TEXT,
  p_session_id UUID,
  p_session_token_hash TEXT,
  p_session_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_member_id UUID := gen_random_uuid();
  v_now TIMESTAMPTZ := NOW();
BEGIN
  INSERT INTO public.watch_parties (
    id,
    room_code,
    title,
    party_name,
    host_id,
    host_participant_id,
    host_profile_id,
    host_name,
    host_avatar,
    host_is_guest,
    media_id,
    media_type,
    is_private,
    status,
    max_participants,
    password_hash,
    selected_server,
    effective_max_age_band,
    content_snapshot,
    settings,
    playback_state,
    queue,
    activity_log,
    expires_at,
    created_at,
    updated_at
  ) VALUES (
    p_party_id,
    p_room_code,
    p_title,
    p_party_name,
    p_host_user_id,
    p_host_participant_id,
    p_host_profile_id,
    p_host_name,
    p_host_avatar,
    COALESCE(p_host_is_guest, FALSE),
    p_media_id,
    p_media_type,
    COALESCE(p_is_private, TRUE),
    COALESCE(p_status, 'OPEN'),
    GREATEST(2, LEAST(50, COALESCE(p_max_participants, 12))),
    p_password_hash,
    COALESCE(p_selected_server, 'vidzen'),
    p_effective_max_age_band,
    COALESCE(p_content_snapshot, '{}'::jsonb),
    COALESCE(p_settings, '{}'::jsonb),
    COALESCE(p_playback_state, '{}'::jsonb),
    '[]'::jsonb,
    COALESCE(p_activity_log, '[]'::jsonb),
    p_expires_at,
    v_now,
    v_now
  );

  INSERT INTO public.watch_party_members (
    id,
    party_id,
    user_id,
    participant_id,
    profile_id,
    guest_name,
    display_name,
    avatar,
    role,
    is_host,
    is_co_host,
    is_guest,
    status,
    is_muted,
    is_camera_on,
    mic_allowed_by_host,
    camera_allowed_by_host,
    max_age_band,
    rating_region,
    joined_at,
    last_seen_at,
    updated_at
  ) VALUES (
    v_member_id,
    p_party_id,
    p_host_user_id,
    p_host_participant_id,
    p_host_profile_id,
    CASE WHEN COALESCE(p_host_is_guest, FALSE) THEN p_host_name ELSE NULL END,
    p_host_name,
    p_host_avatar,
    'host',
    TRUE,
    FALSE,
    COALESCE(p_host_is_guest, FALSE),
    'connected',
    TRUE,
    FALSE,
    TRUE,
    TRUE,
    p_effective_max_age_band,
    p_rating_region,
    v_now,
    v_now,
    v_now
  );

  INSERT INTO public.watch_party_sessions (
    id,
    party_id,
    participant_id,
    user_id,
    profile_id,
    display_name,
    is_guest,
    role,
    session_token_hash,
    status,
    started_at,
    last_seen_at,
    expires_at,
    updated_at
  ) VALUES (
    p_session_id,
    p_party_id,
    p_host_participant_id,
    p_host_user_id,
    p_host_profile_id,
    p_host_name,
    COALESCE(p_host_is_guest, FALSE),
    'host',
    p_session_token_hash,
    'active',
    v_now,
    v_now,
    p_session_expires_at,
    v_now
  );

  IF p_system_message IS NOT NULL AND length(trim(p_system_message)) > 0 THEN
    INSERT INTO public.watch_party_messages (
      id,
      party_id,
      sender_id,
      participant_id,
      profile_id,
      sender_name,
      is_host,
      is_co_host,
      is_guest,
      message,
      message_type,
      is_spoiler,
      created_at
    ) VALUES (
      p_system_message_id,
      p_party_id,
      NULL,
      'system',
      'system',
      'ULTRA+ Cinema',
      FALSE,
      FALSE,
      FALSE,
      left(p_system_message, 500),
      'system',
      FALSE,
      v_now
    );
  END IF;

  RETURN jsonb_build_object(
    'party_id', p_party_id,
    'member_id', v_member_id,
    'session_id', p_session_id,
    'system_message_id', p_system_message_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_watch_party_with_host(
  UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, UUID, TEXT, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_watch_party_with_host(
  UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, UUID, TEXT, TIMESTAMPTZ
) TO service_role;

-- ============================================================================
-- 4. STRICT, NON-RECURSIVE ROW LEVEL SECURITY POLICIES (ALL 7 TABLES)
-- ============================================================================

ALTER TABLE public.watch_parties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_party_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_party_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_party_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_party_bans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_party_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_party_sessions ENABLE ROW LEVEL SECURITY;

-- Drop any overly permissive or legacy policies across the 7 Watch Party tables
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN (
        'watch_parties',
        'watch_party_members',
        'watch_party_messages',
        'watch_party_invitations',
        'watch_party_bans',
        'watch_party_reports',
        'watch_party_sessions'
      )
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END $$;

-- 4A. watch_parties policies
CREATE POLICY "wp_parties_select" ON public.watch_parties
  FOR SELECT
  USING (
    (is_private = FALSE AND COALESCE(status, 'OPEN') NOT IN ('ENDED', 'CANCELLED'))
    OR (auth.uid() IS NOT NULL AND host_id = auth.uid())
    OR (public.wp_is_party_member(id) AND NOT public.wp_is_party_banned(id))
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_parties_insert_auth_host" ON public.watch_parties
  FOR INSERT
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND host_id = auth.uid()
  );

CREATE POLICY "wp_parties_update_host" ON public.watch_parties
  FOR UPDATE
  USING (
    (auth.uid() IS NOT NULL AND host_id = auth.uid())
    OR public.wp_is_admin()
  )
  WITH CHECK (
    (auth.uid() IS NOT NULL AND host_id = auth.uid())
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_parties_delete_host" ON public.watch_parties
  FOR DELETE
  USING (
    (auth.uid() IS NOT NULL AND host_id = auth.uid())
    OR public.wp_is_admin()
  );

-- 4B. watch_party_members policies (zero self-recursion via SECURITY DEFINER helpers)
CREATE POLICY "wp_members_select" ON public.watch_party_members
  FOR SELECT
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR public.wp_is_party_public(party_id)
    OR public.wp_is_party_host(party_id)
    OR (public.wp_is_party_member(party_id) AND NOT public.wp_is_party_banned(party_id))
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_members_insert_self_or_host" ON public.watch_party_members
  FOR INSERT
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND (
      (user_id = auth.uid() AND NOT public.wp_is_party_banned(party_id) AND COALESCE(is_host, FALSE) = FALSE)
      OR public.wp_is_party_host(party_id)
      OR public.wp_is_admin()
    )
  );

CREATE POLICY "wp_members_update_self_or_host" ON public.watch_party_members
  FOR UPDATE
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  )
  WITH CHECK (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
    OR (auth.uid() IS NOT NULL AND user_id = auth.uid() AND COALESCE(is_host, FALSE) = FALSE)
  );

CREATE POLICY "wp_members_delete_self_or_host" ON public.watch_party_members
  FOR DELETE
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

-- 4C. watch_party_messages policies (never expose private room history to non-members)
CREATE POLICY "wp_messages_select" ON public.watch_party_messages
  FOR SELECT
  USING (
    public.wp_is_party_public(party_id)
    OR public.wp_is_party_host(party_id)
    OR (public.wp_is_party_member(party_id) AND NOT public.wp_is_party_banned(party_id))
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_messages_insert_member" ON public.watch_party_messages
  FOR INSERT
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND sender_id = auth.uid()
    AND (public.wp_is_party_member(party_id) OR public.wp_is_party_host(party_id))
    AND NOT public.wp_is_party_banned(party_id)
  );

CREATE POLICY "wp_messages_delete_host_or_sender" ON public.watch_party_messages
  FOR DELETE
  USING (
    (auth.uid() IS NOT NULL AND sender_id = auth.uid())
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

-- 4D. watch_party_invitations policies (host/inviter/targeted invitee only; never leaked publicly)
CREATE POLICY "wp_invitations_select" ON public.watch_party_invitations
  FOR SELECT
  USING (
    (auth.uid() IS NOT NULL AND (invited_by = auth.uid() OR invited_user_id = auth.uid()))
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_invitations_manage_host" ON public.watch_party_invitations
  FOR ALL
  USING (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  )
  WITH CHECK (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

-- 4E. watch_party_bans policies (hosts and admins manage; banned user can check own ban)
CREATE POLICY "wp_bans_select" ON public.watch_party_bans
  FOR SELECT
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_bans_manage_host" ON public.watch_party_bans
  FOR ALL
  USING (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  )
  WITH CHECK (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

-- 4F. watch_party_reports policies (reporter creates own report; host/admin views)
CREATE POLICY "wp_reports_select" ON public.watch_party_reports
  FOR SELECT
  USING (
    (auth.uid() IS NOT NULL AND reporter_id = auth.uid())
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_reports_insert_member" ON public.watch_party_reports
  FOR INSERT
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND reporter_id = auth.uid()
    AND (public.wp_is_party_member(party_id) OR public.wp_is_party_host(party_id))
  );

CREATE POLICY "wp_reports_update_admin_or_host" ON public.watch_party_reports
  FOR UPDATE
  USING (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  )
  WITH CHECK (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

-- 4G. watch_party_sessions policies (owner + host + admin)
CREATE POLICY "wp_sessions_select" ON public.watch_party_sessions
  FOR SELECT
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );

CREATE POLICY "wp_sessions_manage_host_or_admin" ON public.watch_party_sessions
  FOR ALL
  USING (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  )
  WITH CHECK (
    public.wp_is_party_host(party_id)
    OR public.wp_is_admin()
  );
