-- ============================================
-- v87 Migration: catch people who accept after their sequence has ended
--
-- HeyReach never messages someone who accepts once their sequence has
-- finished. ProspectIQ checks for them through the day and moves them into
-- the client's "Late Accepters" campaign (messages only), with the messages
-- already approved for them.
--
-- 1. heyreach_late_accepters: Dan's switch, one row per HeyReach campaign,
--    with the campaign late accepters go into. Off unless he turns it on.
-- 2. heyreach_late_moves: one row per person moved. The unique key is what
--    stops anyone being moved twice, so rows are never deleted.
--
-- Only ProspectIQ's server (service role) reads or writes either table.
-- (013 is the call booking migration, on its own branch.)
--
-- Idempotent and additive: safe to run on the live database before merging.
-- ============================================

CREATE TABLE IF NOT EXISTS public.heyreach_late_accepters (
  heyreach_campaign_id bigint PRIMARY KEY CHECK (heyreach_campaign_id > 0),
  -- NULL = the main workspace
  workspace_id uuid REFERENCES public.heyreach_workspaces(id) ON DELETE CASCADE,
  campaign_name text,
  late_campaign_id bigint NOT NULL CHECK (late_campaign_id > 0),
  late_campaign_name text,
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_checked_at timestamptz,
  -- what the last check found, for the admin page
  last_result jsonb,
  CHECK (late_campaign_id <> heyreach_campaign_id)
);

CREATE TABLE IF NOT EXISTS public.heyreach_late_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  heyreach_campaign_id bigint NOT NULL,
  late_campaign_id bigint NOT NULL,
  -- the /in/ part of their LinkedIn address, lower case
  profile_slug text NOT NULL,
  lead_name text,
  prospect_id uuid REFERENCES public.prospects(id) ON DELETE SET NULL,
  -- moving: being sent now. unsure: HeyReach didn't answer, checked again next time.
  status text NOT NULL CHECK (status IN ('moving', 'moved', 'failed', 'unsure')),
  detail text,
  attempts int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (heyreach_campaign_id, profile_slug)
);

ALTER TABLE public.heyreach_late_accepters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.heyreach_late_moves ENABLE ROW LEVEL SECURITY;
-- No policies: no access with a user's own login.
REVOKE ALL ON public.heyreach_late_accepters FROM anon, authenticated;
REVOKE ALL ON public.heyreach_late_moves FROM anon, authenticated;
