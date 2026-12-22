-- ============================================
-- v86 Migration: book calls when a LinkedIn lead says yes
--
-- HeyReach tells ProspectIQ about every reply in a campaign that has call
-- booking switched on. ProspectIQ reads the reply, and when the lead has
-- agreed to a call it drafts the answer and waits for the adviser (or Dan)
-- to approve it. Nothing is sent and nothing is booked without that.
--
-- 1. heyreach_campaign_access.call_booking: Dan's switch, per assigned
--    campaign, so it can be tried on one client first. The HeyReach webhook
--    ProspectIQ created for it is remembered so it can be removed again.
-- 2. profiles.booking_settings: how each adviser takes calls. Either a
--    booking link (Calendly, GHL...) or their Google Calendar, plus call
--    length and the hours they take calls.
-- 3. calendar_connections: an adviser's Google Calendar. The refresh token
--    is kept encrypted in Supabase Vault, like the HeyReach keys (011), and
--    is read only by ProspectIQ's server.
-- 4. call_bookings: one row per reply read, with the draft, the times
--    offered and what happened.
--
-- Idempotent and additive: safe to run on the live database before merging.
-- ============================================

-- ── 1. The switch, per assigned campaign ──
ALTER TABLE public.heyreach_campaign_access
  ADD COLUMN IF NOT EXISTS call_booking boolean NOT NULL DEFAULT false;
ALTER TABLE public.heyreach_campaign_access
  ADD COLUMN IF NOT EXISTS call_booking_webhook jsonb;

-- ── 2. How each adviser takes calls ──
-- {mode: 'link' | 'google', link_url, minutes, start_hour, end_hour,
--  weekdays: [1..5], notice_hours, days_ahead, timezone}
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS booking_settings jsonb;

-- ── 3. Google Calendar connections ──
CREATE TABLE IF NOT EXISTS public.calendar_connections (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'google' CHECK (provider IN ('google')),
  account_email text,
  -- vault.secrets.id holding the refresh token
  secret_id uuid NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  last_error text
);

ALTER TABLE public.calendar_connections ENABLE ROW LEVEL SECURITY;
-- No policies: no access with a user's own login.
REVOKE ALL ON public.calendar_connections FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.calendar_connection_save(p_user uuid, p_email text, p_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault
AS $$
DECLARE
  v_secret uuid;
BEGIN
  IF p_token IS NULL OR length(trim(p_token)) < 10 THEN
    RAISE EXCEPTION 'Google did not return a usable token.';
  END IF;
  SELECT secret_id INTO v_secret FROM public.calendar_connections WHERE user_id = p_user;
  IF v_secret IS NULL THEN
    v_secret := vault.create_secret(trim(p_token), 'google_calendar_' || p_user::text || '_' || extract(epoch FROM now())::bigint::text, 'Google Calendar refresh token');
    INSERT INTO public.calendar_connections (user_id, account_email, secret_id) VALUES (p_user, p_email, v_secret);
  ELSE
    PERFORM vault.update_secret(v_secret, trim(p_token));
    UPDATE public.calendar_connections SET account_email = p_email, connected_at = now(), last_error = NULL WHERE user_id = p_user;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.calendar_connection_token(p_user uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, vault
AS $$
  SELECT s.decrypted_secret
    FROM public.calendar_connections c
    JOIN vault.decrypted_secrets s ON s.id = c.secret_id
   WHERE c.user_id = p_user;
$$;

CREATE OR REPLACE FUNCTION public.calendar_connection_delete(p_user uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault
AS $$
DECLARE
  v_secret uuid;
BEGIN
  SELECT secret_id INTO v_secret FROM public.calendar_connections WHERE user_id = p_user;
  DELETE FROM public.calendar_connections WHERE user_id = p_user;
  IF v_secret IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.calendar_connection_save(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.calendar_connection_token(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.calendar_connection_delete(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.calendar_connection_save(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.calendar_connection_token(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.calendar_connection_delete(uuid) TO service_role;

-- ── 4. Replies read, and the calls they lead to ──
CREATE TABLE IF NOT EXISTS public.call_bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- the adviser whose campaign it is (the user the campaign is assigned to)
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  -- the HeyReach workspace (NULL = the main workspace)
  workspace_id uuid REFERENCES public.heyreach_workspaces(id) ON DELETE CASCADE,
  heyreach_campaign_id bigint,
  linkedin_account_id bigint NOT NULL,
  conversation_id text NOT NULL,
  prospect_id uuid REFERENCES public.prospects(id) ON DELETE SET NULL,
  lead_name text,
  lead_company text,
  lead_profile_url text,
  lead_email text,
  -- what they wrote since the last message from our side, and when
  reply_text text NOT NULL,
  reply_at timestamptz NOT NULL,
  -- the last few messages, oldest first: [{from: 'us' | 'them', body, at}]
  thread jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- what the AI made of it
  intent text NOT NULL DEFAULT 'unread',
  reading jsonb,
  status text NOT NULL DEFAULT 'checking' CHECK (status IN (
    'checking',     -- being read now
    'ignored',      -- not about a call; nothing to do
    'to_approve',   -- waiting for the adviser
    'sending',      -- approved; the event and message are going out now
    'sent',         -- reply sent (times or link offered), waiting for them
    'booked',       -- in the calendar and confirmed to them
    'dismissed',    -- the adviser chose not to
    'superseded',   -- they wrote again before it was approved
    'failed'        -- reading or sending went wrong; see error
  )),
  -- 'link' | 'google' | 'none' when it was drafted
  mode text,
  draft text,
  -- times offered in the reply: [{start, end}] (ISO, UTC)
  slots jsonb,
  -- the call to put in the calendar: {start, end}
  booking_time jsonb,
  -- the Google Calendar event once made: {id, link, meet}
  event jsonb,
  -- the earlier row in this conversation that offered times
  parent_id uuid REFERENCES public.call_bookings(id) ON DELETE SET NULL,
  sent_message text,
  error text,
  decided_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- each reply is read once, however many times HeyReach tells us about it
  UNIQUE (conversation_id, reply_at)
);

CREATE INDEX IF NOT EXISTS idx_call_bookings_user_status ON public.call_bookings(user_id, status);
CREATE INDEX IF NOT EXISTS idx_call_bookings_conversation ON public.call_bookings(conversation_id);

ALTER TABLE public.call_bookings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own call bookings" ON public.call_bookings;
CREATE POLICY "Users can view own call bookings"
  ON public.call_bookings FOR SELECT
  USING (auth.uid() = user_id);

-- Only ProspectIQ's server writes (service role), after checking who asked.
REVOKE INSERT, UPDATE, DELETE ON public.call_bookings FROM anon, authenticated;
