// v77: shared bits for the /api/heyreach/* routes. Admin only in v77; from
// v79 the sending routes also serve users with a HeyReach campaign assigned.

import { createHash } from 'crypto'
import type { DeepResearchState } from '@/lib/deep-research/state'
import { NextResponse } from 'next/server'
import type { User } from '@supabase/supabase-js'
import { createClient, createAdminClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import { linkedInProfileSlug } from '@/lib/linkedin'
import { HEYREACH_MESSAGE_FIELDS, type HeyReachState, type HeyReachStatus } from '@/lib/heyreach-shared'
import { campaignGrants, sendGrants, visibleCampaigns, workspacesFor, type CampaignGrant } from '@/lib/heyreach-access'
import { ACCESS_COLUMNS, accessMessage, planAccess, type AccessProfile } from '@/lib/access'
import { assignedCampaigns, campaignsAcrossWorkspaces, listWorkspaces, type WorkspaceCampaign } from '@/lib/heyreach-workspaces'
import type { HeyReachCampaign } from '@/lib/heyreach'

type ServerClient = ReturnType<typeof createClient>

/** Signed-in admin, or a 404 (the feature is invisible to everyone else). */
export async function requireHeyReachAdmin(): Promise<
  { supabase: ServerClient; user: User; response?: undefined } | { response: NextResponse }
> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdmin(user.email)) {
    return { response: NextResponse.json({ error: 'Not found' }, { status: 404 }) }
  }
  return { supabase, user }
}

/**
 * v79: someone who may write, approve and send LinkedIn messages: an admin,
 * or a user with an active plan and at least one HeyReach campaign they may
 * send into (can_send). A pipeline-only grant doesn't count. Everyone else
 * gets a 404 (or a 403 saying their plan has ended). grants is null for an
 * admin (every campaign); otherwise it holds only the send grants.
 */
export async function requireHeyReachSender(): Promise<
  { supabase: ServerClient; user: User; admin: boolean; grants: CampaignGrant[] | null; response?: undefined } | { response: NextResponse }
> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { response: NextResponse.json({ error: 'Not found' }, { status: 404 }) }
  if (isAdmin(user.email)) return { supabase, user, admin: true, grants: null }
  const grants = sendGrants(await campaignGrants(supabase, user.id))
  if (grants.length === 0) return { response: NextResponse.json({ error: 'Not found' }, { status: 404 }) }
  const { data: profile } = await supabase.from('profiles').select(ACCESS_COLUMNS).eq('id', user.id).single()
  const reason = profile ? planAccess(profile as AccessProfile) : 'no_plan'
  if (reason !== 'ok') {
    return { response: NextResponse.json({ error: accessMessage(reason).replace('research prospects', 'send LinkedIn messages').replace('researching prospects', 'sending LinkedIn messages') }, { status: 403 }) }
  }
  return { supabase, user, admin: false, grants }
}

/** Whether this user may open Send to LinkedIn (pages use this; routes use requireHeyReachSender). */
export async function canOpenSendToLinkedIn(supabase: ServerClient, userId: string, email: string | null | undefined): Promise<boolean> {
  if (isAdmin(email)) return true
  if (sendGrants(await campaignGrants(supabase, userId)).length === 0) return false
  const { data: profile } = await supabase.from('profiles').select(ACCESS_COLUMNS).eq('id', userId).single()
  return !!profile && planAccess(profile as AccessProfile) === 'ok'
}

/**
 * The HeyReach campaigns this person can see and send into, across the
 * workspaces their grants point at (admins: every workspace).
 */
export async function userCampaigns(grants: CampaignGrant[] | null, clientTimeoutMs?: number): Promise<{
  campaigns: WorkspaceCampaign[]
  errors: { workspaceName: string; error: string }[]
  /** v82: live details for a client's campaigns (keyed by campaignKey), so the caller can skip a second lookup. */
  details?: Map<string, HeyReachCampaign>
}> {
  const workspaces = workspacesFor(await listWorkspaces(), grants)
  if (grants !== null) {
    // v82: a client's campaigns are known from their grants, so read just
    // those by ID rather than listing every campaign in the workspace.
    const { campaigns, errors, details } = await assignedCampaigns(workspaces, grants, clientTimeoutMs)
    return { campaigns: visibleCampaigns(campaigns, grants), errors, details }
  }
  const { campaigns, errors } = await campaignsAcrossWorkspaces(workspaces)
  return { campaigns: visibleCampaigns(campaigns, grants), errors }
}

/** True when this person may send into this campaign in this workspace (a can_send grant, or admin). */
export function maySendInto(grants: CampaignGrant[] | null, heyreachCampaignId: number, workspaceId: string | null): boolean {
  if (grants === null) return true
  return grants.some((g) => g.canSend && g.heyreachCampaignId === heyreachCampaignId && g.workspaceId === workspaceId)
}

export interface TestProspect {
  id: string
  campaign_id: string
  name: string
  role: string | null
  company: string | null
  location: string | null
  headline: string | null
  linkedin_url: string | null
  status: string
  research_notes: string | null
  key_trigger: string | null
  total_score: number | null
  heyreach: HeyReachState | null
  /** v81: deep research state and findings */
  deep_research: DeepResearchState | null
}

export interface TestCampaign {
  id: string
  purpose: string | null
  niche: string | null
  sender_name: string | null
  service_profile: Record<string, string | null> | null
  custom_instructions: string | null
}

/** Loads one of the user's prospects with its campaign and account profile. */
export async function loadTestProspect(
  supabase: ServerClient,
  userId: string,
  campaignId: string,
  prospectId: string
): Promise<
  | { prospect: TestProspect; campaign: TestCampaign; profile: { niche: string | null; sender_name: string | null; service_profile: Record<string, string | null> | null } | null; response?: undefined }
  | { response: NextResponse }
> {
  const [prospectRes, campaignRes, profileRes] = await Promise.all([
    supabase
      .from('prospects')
      .select('id, campaign_id, name, role, company, location, headline, linkedin_url, status, research_notes, key_trigger, total_score, heyreach')
      .eq('id', prospectId)
      .eq('user_id', userId)
      .maybeSingle(),
    supabase
      .from('campaigns')
      .select('id, purpose, niche, sender_name, service_profile, custom_instructions')
      .eq('id', campaignId)
      .eq('user_id', userId)
      .maybeSingle(),
    supabase.from('profiles').select('niche, sender_name, service_profile').eq('id', userId).single(),
  ])
  const prospect = prospectRes.data as TestProspect | null
  const campaign = campaignRes.data as TestCampaign | null
  // v81: read on its own, so this still works before migration 012 adds the column.
  if (prospect) {
    const deepRes = await supabase.from('prospects').select('deep_research').eq('id', prospectId).maybeSingle()
    prospect.deep_research = ((deepRes.data as { deep_research?: unknown } | null)?.deep_research || null) as DeepResearchState | null
  }
  // Recruitment (adviser) campaigns are not part of the HeyReach test.
  if (!prospect || !campaign || prospect.campaign_id !== campaign.id || campaign.purpose === 'advisers') {
    return { response: NextResponse.json({ error: 'Prospect not found' }, { status: 404 }) }
  }
  return { prospect, campaign, profile: profileRes.data }
}

/**
 * Whether this LinkedIn profile is on the user's exclusions: their Ulinc
 * contacts, or someone ProspectIQ already pushed into HeyReach. Throws if the
 * check can't be made, so callers fail closed.
 */
export async function exclusionFor(userId: string, profileUrl: string | null | undefined): Promise<'ulinc' | 'heyreach' | null> {
  const slug = linkedInProfileSlug(profileUrl)
  if (!slug) return null
  const { data, error } = await createAdminClient()
    .from('linkedin_exclusions')
    .select('source')
    .eq('user_id', userId)
    .eq('profile_slug', slug)
  if (error) throw new Error(`Could not check your LinkedIn exclusions: ${error.message}`)
  const sources = (data || []).map((r) => r.source as string)
  if (sources.includes('ulinc')) return 'ulinc'
  if (sources.includes('heyreach')) return 'heyreach'
  return null
}

export function exclusionMessage(source: 'ulinc' | 'heyreach'): string {
  return source === 'ulinc'
    ? 'This person is in your Ulinc contacts, so they are left out.'
    : 'This person has already been sent to HeyReach.'
}

/** Fingerprint of everything that would be sent. Set at approval, checked at push. */
export function approvalHash(state: HeyReachState): string {
  const parts = [
    (state.first_name || '').trim(),
    (state.last_name || '').trim(),
    linkedInProfileSlug(state.profile_url) || '',
    ...HEYREACH_MESSAGE_FIELDS.map((f) => (state.msgs?.[f] || '').trim()),
  ]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/**
 * Saves the HeyReach state only if the row is still in a status we expect
 * (null = no HeyReach state yet). Returns false when something else changed
 * it first (another tab, a push in progress), so two requests can't both act
 * on the same person. pushingBefore: for a stuck push, only if it started
 * before this time. Uses save_prospect_heyreach_if (migration 009).
 */
export async function saveHeyReachIf(
  prospectId: string,
  userId: string,
  expected: Array<HeyReachStatus | null>,
  next: HeyReachState,
  pushingBefore?: string,
  expectedHash?: string
): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc('save_prospect_heyreach_if', {
    p_prospect_id: prospectId,
    p_user_id: userId,
    p_expected: expected.filter((s): s is HeyReachStatus => !!s),
    p_allow_null: expected.includes(null),
    p_next: next,
    p_pushing_before: pushingBefore ?? null,
    p_expected_hash: expectedHash ?? null,
  })
  if (error) throw new Error(`Could not save: ${error.message}`)
  return data === true
}

/** Campaign service profile over the account one, field by field. */
export function mergedServiceProfile(
  campaign: TestCampaign,
  profile: { service_profile: Record<string, string | null> | null } | null
) {
  const a = (profile?.service_profile || {}) as Record<string, string | null>
  const c = (campaign.service_profile || {}) as Record<string, string | null>
  return {
    what_you_do: c.what_you_do || a.what_you_do || null,
    who_you_help: c.who_you_help || a.who_you_help || null,
    key_outcomes: c.key_outcomes || a.key_outcomes || null,
    minimum_threshold: c.minimum_threshold || a.minimum_threshold || null,
    geographic_focus: c.geographic_focus || a.geographic_focus || null,
  }
}
