// v77: HeyReach test types and checks shared by the browser and the server.
// No secrets and no server-only imports here. Relative imports only: the late
// accepter job (v87) is bundled by Netlify, which doesn't read the "@/" alias.

import { linkedInProfileSlug } from './linkedin'
import { cleanPersonName } from './names'

/** The live campaign the five-person test goes into. */
export const HEYREACH_TEST_CAMPAIGN = 'ProspectIQ test'

/** Custom variable names. Each HeyReach message step uses one of these. */
export const HEYREACH_MESSAGE_FIELDS = ['msg_1', 'msg_2', 'msg_3', 'msg_4'] as const
export type HeyReachMessageField = (typeof HEYREACH_MESSAGE_FIELDS)[number]
export type HeyReachMessages = Record<HeyReachMessageField, string>

export const HEYREACH_MESSAGE_LABELS: Record<HeyReachMessageField, string> = {
  msg_1: 'Welcome (24 hours after they accept)',
  msg_2: 'Relationship (5 to 7 days later)',
  msg_3: 'Priority check (5 to 7 days later)',
  msg_4: 'Exit (5 to 7 days later)',
}

/** Suggested lengths. Over these is flagged, not blocked. */
export const HEYREACH_MESSAGE_SOFT_LIMITS: Record<HeyReachMessageField, number> = {
  // v84: shorter sequence (was 300 / 600 / 600 / 400)
  msg_1: 180,
  msg_2: 350,
  msg_3: 350,
  msg_4: 250,
}

export type HeyReachStatus = 'draft' | 'approved' | 'rejected' | 'pushing' | 'pushed' | 'push_failed'

export interface HeyReachPushRecord {
  at: string
  /** v79: the HeyReach workspace (null = main workspace) */
  heyreach_workspace_id?: string | null
  heyreach_campaign_id: number
  heyreach_campaign_name: string
  heyreach_campaign_status: string
  linkedin_account_id: number
  sent_lead: Record<string, unknown>
  response: { status: number; ms: number; added: number; updated: number; failed: number; body: unknown } | null
  /**
   * GetLead after the push: who HeyReach matched on LinkedIn (a short
   * summary, not msg_1 to msg_4, which GetLead doesn't return), plus any
   * warnings from the live profile, e.g. a "Retired" headline.
   */
  read_back: { status: number; body: unknown; warnings?: string[] } | { error: string } | { skipped: string } | null
  outcome: 'accepted' | 'rejected'
  /** True when a stuck push was resolved by finding the lead already in HeyReach. */
  recovered?: boolean
}

/**
 * v85: new text for someone already in HeyReach. It sits beside the sent
 * messages until it's approved and HeyReach has taken it; only then does it
 * replace msgs. The person stays "pushed" throughout.
 */
export interface HeyReachChange {
  msgs: Partial<HeyReachMessages>
  status: 'draft' | 'approved'
  approved_at?: string
  /** Fingerprint of names, profile and the new messages at approval. Sending refuses if they changed. */
  approved_hash?: string
  /** The last send of this change failed or was unclear; the plain reason. */
  error?: string
}

/** v85: one time new text was sent to HeyReach for someone already there. */
export interface HeyReachChangeRecord {
  at: string
  previous_msgs: Partial<HeyReachMessages>
  msgs: Partial<HeyReachMessages>
  heyreach_campaign_id: number
  response: { status: number; ms: number; added: number; updated: number; failed: number; body: unknown }
  /** updated = HeyReach changed the lead it had; added = HeyReach took them as a new lead (they weren't in the campaign) */
  outcome: 'updated' | 'added'
}

export interface HeyReachState {
  first_name?: string
  last_name?: string
  profile_url?: string
  msgs?: Partial<HeyReachMessages>
  status?: HeyReachStatus
  /** v85: a change waiting to replace the messages HeyReach holds (only while pushed) */
  change?: HeyReachChange
  /** v85: every change HeyReach has taken, oldest first */
  changes?: HeyReachChangeRecord[]
  approved_at?: string
  /** Fingerprint of names, profile and messages at approval. Push refuses if they changed. */
  approved_hash?: string
  rejected_at?: string
  /** When the current push started. A push stuck longer than a minute can be checked. */
  pushing_at?: string
  push?: HeyReachPushRecord
  push_error?: string
  /** v79: where a push in progress is going, so a stuck push is checked in the same workspace */
  push_target?: { heyreach_campaign_id: number; workspace_id: string | null }
}

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'professor', 'sir', 'dame', 'lord', 'lady', 'rev'])

/**
 * First name is the first word; last name is the rest. Credentials and a
 * leading title (Mr, Dr, Sir...) are stripped first. Always checked in review.
 */
export function splitName(fullName: string): { first: string; last: string } {
  const clean = cleanPersonName(fullName || '').trim().replace(/\s+/g, ' ')
  const parts = clean.split(' ')
  while (parts.length > 2 && HONORIFICS.has(parts[0].replace(/\.$/, '').toLowerCase())) parts.shift()
  return { first: parts[0] || '', last: parts.slice(1).join(' ') }
}

/**
 * Why a person can't be pushed yet. Empty when they can.
 * Rule: never push anyone missing a message, first name, last name or exact profile URL.
 */
export function pushProblems(state: HeyReachState | null | undefined): string[] {
  const problems: string[] = []
  if (!state?.first_name?.trim()) problems.push('first name')
  if (!state?.last_name?.trim()) problems.push('last name')
  const slug = linkedInProfileSlug(state?.profile_url)
  if (!slug) problems.push('exact LinkedIn profile URL')
  // Member-ID links (/in/ACwAA...) are case-sensitive and break when tidied.
  else if (/^ac[wo]aa/.test(slug)) problems.push('a named LinkedIn profile URL (member-ID links can\'t be used)')
  for (const f of HEYREACH_MESSAGE_FIELDS) {
    if (!state?.msgs?.[f]?.trim()) problems.push(f)
  }
  return problems
}
