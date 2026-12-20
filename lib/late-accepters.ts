// v87: people who accept after their sequence has ended.
//
// HeyReach finishes a lead once the "not accepted" wait runs out. If they
// accept after that, it shows them as accepted but never messages them. This
// finds them and moves them into the client's messages-only "Late Accepters"
// campaign, with the messages already approved for them in ProspectIQ.
//
// Shared by the Netlify scheduled function (netlify/functions/late-accepters.ts)
// and the admin route (/api/heyreach/late-accepters), because scheduled
// functions only run on the published live site, not on previews.
//
// Nobody is moved unless all of these hold:
// - Dan has switched it on for that campaign (off by default)
// - HeyReach says they accepted, their sequence has finished, and no message
//   has gone to them
// - they aren't in the Late Accepters campaign already
// - ProspectIQ sent them, and the messages it holds are the approved ones
// - the Late Accepters campaign is running, and sends from the same LinkedIn
//   they connected with
// - HeyReach's inbox shows no conversation with them, so someone already
//   messaged by hand isn't sent a "thanks for connecting"
// Anyone who fails a check is reported, not moved. Each person is claimed in
// heyreach_late_moves first, so two runs can't both move them.
//
// Relative imports only: Netlify's function bundler doesn't read "@/".

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addLeadToHeyReach, campaignProblem, getCampaignLeads, getHeyReachCampaign, hasConversation, type HeyReachCampaign } from './heyreach'
import { leadStage, type PipelineLead } from './heyreach-pipeline'
import { approvedMessages } from './heyreach-approval'
import type { HeyReachMessages, HeyReachState } from './heyreach-shared'
import { canonicalProfileUrl, linkedInProfileSlug } from './linkedin'

/** The most people moved from one campaign in one check. The rest wait for the next. */
export const MAX_MOVES_PER_CHECK = 10
const MAX_ATTEMPTS = 3
/** A claim left unfinished this long can be tried again. */
const RETRY_AFTER_MS = 10 * 60_000

export interface LateSetting {
  heyreach_campaign_id: number
  workspace_id: string | null
  campaign_name: string | null
  late_campaign_id: number
  late_campaign_name: string | null
  enabled: boolean
  last_checked_at: string | null
  last_result: LateCheckResult | null
}

export type LateOutcome =
  /** moved into the Late Accepters campaign */
  | 'moved'
  /** would be moved (a check that changes nothing) */
  | 'would_move'
  /** already in the Late Accepters campaign */
  | 'already_there'
  /** left for a person to deal with; detail says why */
  | 'needs_you'
  /** not finished this time, tried again at the next check */
  | 'later'

export interface LatePerson {
  name: string
  profileUrl: string | null
  outcome: LateOutcome
  detail: string | null
}

export interface LateCheckResult {
  checkedAt: string
  /** Request still out, sequence ended: they'd be late accepters if they said yes. */
  waiting: number
  people: LatePerson[]
  /** Why the check couldn't be done or finished. */
  problem: string | null
}

interface ProspectRow {
  id: string
  company: string | null
  role: string | null
  location: string | null
  linkedin_url: string | null
  heyreach: HeyReachState | null
}

interface MoveRow {
  id: string
  profile_slug: string
  status: 'moving' | 'moved' | 'failed' | 'unsure'
  attempts: number
  updated_at: string
}

/** "relation does not exist" in its Postgres and PostgREST forms: migration 014 hasn't been run. */
export function tablesMissing(message: string | null | undefined): boolean {
  return /heyreach_late_(accepters|moves)/.test(message || '') && /does not exist|schema cache|could not find/i.test(message || '')
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function keyFor(client: SupabaseClient, workspaceId: string | null): Promise<string | undefined> {
  if (!workspaceId) return undefined
  const { data, error } = await client.rpc('heyreach_workspace_key', { p_id: workspaceId })
  if (error) throw new Error(`Could not read the workspace's HeyReach key: ${error.message}`)
  if (typeof data !== 'string' || !data) throw new Error('That HeyReach workspace has no key saved.')
  return data
}

/** Everyone ProspectIQ sent into this HeyReach campaign, by profile. */
async function sentProspects(client: SupabaseClient, campaignId: number): Promise<Map<string, ProspectRow>> {
  const map = new Map<string, ProspectRow>()
  const page = 1000
  for (let from = 0; from < 20_000; from += page) {
    const { data, error } = await client
      .from('prospects')
      .select('id, company, role, location, linkedin_url, heyreach')
      .not('heyreach', 'is', null)
      .order('id', { ascending: true })
      .range(from, from + page - 1)
    if (error) throw new Error(`Could not read the prospects: ${error.message}`)
    const rows = (data || []) as unknown as ProspectRow[]
    for (const row of rows) {
      const hr = row.heyreach
      const sentTo = hr?.push_target?.heyreach_campaign_id ?? hr?.push?.heyreach_campaign_id
      if (hr?.status !== 'pushed' || Number(sentTo) !== campaignId) continue
      const slug = linkedInProfileSlug(hr.profile_url || row.linkedin_url)
      if (slug) map.set(slug, row)
    }
    if (rows.length < page) break
  }
  return map
}

async function earlierMoves(client: SupabaseClient, campaignId: number): Promise<{ moves: Map<string, MoveRow>; ready: boolean }> {
  const { data, error } = await client
    .from('heyreach_late_moves')
    .select('id, profile_slug, status, attempts, updated_at')
    .eq('heyreach_campaign_id', campaignId)
    .limit(5000)
  if (error) {
    if (tablesMissing(error.message)) return { moves: new Map(), ready: false }
    throw new Error(`Could not read who has been moved already: ${error.message}`)
  }
  return { moves: new Map(((data || []) as MoveRow[]).map((m) => [m.profile_slug, m])), ready: true }
}

/** Takes this person for this run. null when another run has them. */
async function claim(
  client: SupabaseClient,
  move: { heyreach_campaign_id: number; late_campaign_id: number; profile_slug: string; lead_name: string; prospect_id: string },
  earlier: MoveRow | undefined
): Promise<string | null> {
  const now = new Date().toISOString()
  if (earlier) {
    // Only if nothing has touched the row since it was read.
    const { data, error } = await client
      .from('heyreach_late_moves')
      .update({ status: 'moving', detail: null, attempts: earlier.attempts + 1, late_campaign_id: move.late_campaign_id, updated_at: now })
      .eq('id', earlier.id)
      .eq('updated_at', earlier.updated_at)
      .neq('status', 'moved')
      .select('id')
    if (error) throw new Error(`Could not record the move: ${error.message}`)
    return data?.[0]?.id ?? null
  }
  const { data, error } = await client.from('heyreach_late_moves').insert({ ...move, status: 'moving', updated_at: now }).select('id')
  if (error) {
    if (error.code === '23505') return null
    throw new Error(`Could not record the move: ${error.message}`)
  }
  return data?.[0]?.id ?? null
}

async function settle(client: SupabaseClient, id: string, status: MoveRow['status'], detail: string | null): Promise<void> {
  const { error } = await client.from('heyreach_late_moves').update({ status, detail, updated_at: new Date().toISOString() }).eq('id', id)
  // The claim stays "moving". The next check finds them in the campaign, or tries again.
  if (error) console.error(`[Late accepters] Could not save the result of move ${id}: ${error.message}`)
}

interface Ready {
  lead: PipelineLead
  name: string
  slug: string
  profileUrl: string
  prospect: ProspectRow
  messages: HeyReachMessages
  accountId: number
}

/**
 * Whether ProspectIQ can move this person: it sent them, the messages it
 * holds are the approved ones, and the Late Accepters campaign sends from the
 * LinkedIn account they connected with. Pure, so it can be tested.
 */
export function readyToMove(lead: PipelineLead, prospect: ProspectRow | undefined, lateAccountIds: number[]): { ready: Ready } | { reason: string } {
  const name = [prospect?.heyreach?.first_name, prospect?.heyreach?.last_name].filter(Boolean).join(' ') || lead.name
  if (!prospect?.heyreach) return { reason: "ProspectIQ didn't send this person, so it has no messages for them. Message them yourself." }
  const state = prospect.heyreach
  const slug = linkedInProfileSlug(state.profile_url)
  const profileUrl = canonicalProfileUrl(state.profile_url)
  if (!slug || !profileUrl || !state.first_name?.trim() || !state.last_name?.trim()) return { reason: 'Their name or LinkedIn profile is missing in ProspectIQ. Message them yourself.' }
  const messages = approvedMessages(state)
  if (!messages) return { reason: "The messages saved for them aren't the ones that were approved. Message them yourself." }
  const accountId = Number(state.push?.linkedin_account_id)
  if (!lateAccountIds.includes(accountId)) return { reason: 'The Late Accepters campaign sends from a different LinkedIn account. Add the right one to it in HeyReach.' }
  return { ready: { lead, name, slug, profileUrl, prospect, messages, accountId } }
}

export interface LateCheckInput {
  heyreach_campaign_id: number
  workspace_id: string | null
  late_campaign_id: number
}

/**
 * Checks one campaign. dryRun only reads: it says who would be moved and
 * moves nobody. Never throws; a check that couldn't be done says why.
 */
export async function checkLateAccepters(
  client: SupabaseClient,
  input: LateCheckInput,
  opts: { dryRun: boolean; deadline: number }
): Promise<LateCheckResult> {
  const result: LateCheckResult = { checkedAt: new Date().toISOString(), waiting: 0, people: [], problem: null }
  const left = () => opts.deadline - Date.now()
  const add = (name: string, profileUrl: string | null, outcome: LateOutcome, detail: string | null = null) => result.people.push({ name, profileUrl, outcome, detail })

  try {
    const apiKey = await keyFor(client, input.workspace_id)
    const main = await getCampaignLeads(input.heyreach_campaign_id, { deadline: Date.now() + Math.min(6000, left() - 1500), apiKey })
    result.waiting = main.leads.filter((l) => leadStage(l) === 'ended').length
    if (main.truncated) result.problem = `HeyReach only gave ${main.leads.length} of ${main.totalCount} people this time. The rest are checked next time.`
    const stuck = main.leads.filter((l) => leadStage(l) === 'stuck')
    if (stuck.length === 0) return result

    let late: HeyReachCampaign | null = null
    const [lateRes, lateLeadsRes, prospectsRes, movesRes] = await Promise.allSettled([
      getHeyReachCampaign(input.late_campaign_id, Math.max(1500, Math.min(4000, left() - 1000)), apiKey),
      getCampaignLeads(input.late_campaign_id, { deadline: Date.now() + Math.max(1500, Math.min(5000, left() - 800)), apiKey }),
      sentProspects(client, input.heyreach_campaign_id),
      earlierMoves(client, input.heyreach_campaign_id),
    ])
    for (const r of [lateRes, lateLeadsRes, prospectsRes, movesRes]) if (r.status === 'rejected') throw r.reason
    late = (lateRes as PromiseFulfilledResult<HeyReachCampaign | null>).value
    const lateLeads = (lateLeadsRes as PromiseFulfilledResult<Awaited<ReturnType<typeof getCampaignLeads>>>).value
    const prospects = (prospectsRes as PromiseFulfilledResult<Map<string, ProspectRow>>).value
    const { moves, ready: tablesReady } = (movesRes as PromiseFulfilledResult<Awaited<ReturnType<typeof earlierMoves>>>).value

    const lateProblem = campaignProblem(late, late?.name || `campaign ${input.late_campaign_id}`)
    // Not knowing who is in it already could message someone twice.
    const blocked = lateProblem || (lateLeads.truncated ? "Couldn't read everyone in the Late Accepters campaign in time." : null) || (!opts.dryRun && !tablesReady ? 'Run migration 014 in Supabase first.' : null)
    if (blocked || !late) {
      for (const l of stuck) add(l.name, l.profileUrl, 'later', null)
      result.problem = blocked || 'The Late Accepters campaign was not found.'
      return result
    }

    const alreadyThere = new Set(lateLeads.leads.map((l) => linkedInProfileSlug(l.profileUrl)).filter((s): s is string => !!s))
    let moved = 0
    for (const lead of stuck) {
      const leadSlug = linkedInProfileSlug(lead.profileUrl)
      const earlier = leadSlug ? moves.get(leadSlug) : undefined
      if (leadSlug && alreadyThere.has(leadSlug)) {
        if (earlier && earlier.status !== 'moved' && !opts.dryRun) await settle(client, earlier.id, 'moved', 'Found in the Late Accepters campaign.')
        add(lead.name, lead.profileUrl, 'already_there', 'Their first message goes out on that campaign\'s schedule.')
        continue
      }
      const check = readyToMove(lead, leadSlug ? prospects.get(leadSlug) : undefined, late.accountIds)
      if ('reason' in check) {
        add(lead.name, lead.profileUrl, 'needs_you', check.reason)
        continue
      }
      const p = check.ready
      if (earlier?.status === 'moved') {
        // Moved before, and no longer in that campaign: someone took them out on purpose.
        add(p.name, p.profileUrl, 'needs_you', 'Moved before, but no longer in the Late Accepters campaign. Left alone.')
        continue
      }
      if (earlier && earlier.attempts >= MAX_ATTEMPTS) {
        add(p.name, p.profileUrl, 'needs_you', `HeyReach wouldn't take them after ${MAX_ATTEMPTS} tries. Add them to the Late Accepters campaign yourself.`)
        continue
      }
      if (earlier && Date.now() - new Date(earlier.updated_at).getTime() < RETRY_AFTER_MS) {
        add(p.name, p.profileUrl, 'later', 'Tried a few minutes ago. Checked again next time.')
        continue
      }
      if (moved >= MAX_MOVES_PER_CHECK || left() < (opts.dryRun ? 1500 : 6500)) {
        add(p.name, p.profileUrl, 'later', 'Next check.')
        continue
      }
      try {
        if (await hasConversation(p.profileUrl, p.accountId, apiKey, Math.max(1200, Math.min(4000, left() - (opts.dryRun ? 300 : 5000))))) {
          add(p.name, p.profileUrl, 'needs_you', 'There are already messages between them, so they were left alone.')
          continue
        }
      } catch (err) {
        console.warn(`[Late accepters] Conversation check failed for ${p.slug}: ${text(err)}`)
        add(p.name, p.profileUrl, 'later', "Couldn't check whether they've been messaged already.")
        continue
      }
      if (opts.dryRun) {
        add(p.name, p.profileUrl, 'would_move')
        moved++
        continue
      }

      const id = await claim(client, { heyreach_campaign_id: input.heyreach_campaign_id, late_campaign_id: late.id, profile_slug: p.slug, lead_name: p.name, prospect_id: p.prospect.id }, earlier)
      if (!id) {
        add(p.name, p.profileUrl, 'later', 'Another check is moving them now.')
        continue
      }
      moved++
      try {
        const res = await addLeadToHeyReach(
          late.id,
          p.accountId,
          {
            firstName: p.prospect.heyreach!.first_name!.trim(),
            lastName: p.prospect.heyreach!.last_name!.trim(),
            profileUrl: p.profileUrl,
            companyName: p.prospect.company,
            position: p.prospect.role,
            location: p.prospect.location,
            messages: p.messages,
          },
          Math.max(2000, Math.min(6000, left() - 800)),
          apiKey
        )
        const answer = `HeyReach returned ${res.reply.status}: added ${res.added}, updated ${res.updated}, failed ${res.failed}.`
        if (res.reply.ok && res.failed === 0 && res.added + res.updated >= 1) {
          await settle(client, id, 'moved', answer)
          add(p.name, p.profileUrl, 'moved', "Their first message goes out on that campaign's schedule.")
        } else {
          // A server error doesn't say whether they were taken. The next check looks.
          await settle(client, id, res.reply.status >= 500 ? 'unsure' : 'failed', answer)
          add(p.name, p.profileUrl, 'later', `${answer} Tried again next time.`)
        }
      } catch (err) {
        await settle(client, id, 'unsure', text(err))
        add(p.name, p.profileUrl, 'later', "HeyReach didn't answer in time. Checked again next time.")
      }
    }
  } catch (err) {
    result.problem = text(err)
  }
  return result
}

const SETTING_COLUMNS = 'heyreach_campaign_id, workspace_id, campaign_name, late_campaign_id, late_campaign_name, enabled, last_checked_at, last_result'

/** Every campaign it's been set up for. ready: false until migration 014 has been run. */
export async function lateSettings(client: SupabaseClient): Promise<{ ready: boolean; settings: LateSetting[] }> {
  const { data, error } = await client.from('heyreach_late_accepters').select(SETTING_COLUMNS).order('campaign_name', { ascending: true })
  if (error) {
    if (tablesMissing(error.message)) return { ready: false, settings: [] }
    throw new Error(error.message)
  }
  const settings = ((data || []) as unknown as LateSetting[]).map((s) => ({ ...s, heyreach_campaign_id: Number(s.heyreach_campaign_id), late_campaign_id: Number(s.late_campaign_id) }))
  return { ready: true, settings }
}

/** Checks a campaign for real and saves what it found. */
export async function runOne(client: SupabaseClient, setting: LateSetting, deadline: number): Promise<LateCheckResult> {
  const result = await checkLateAccepters(client, setting, { dryRun: false, deadline })
  const { error } = await client
    .from('heyreach_late_accepters')
    .update({ last_checked_at: result.checkedAt, last_result: result })
    .eq('heyreach_campaign_id', setting.heyreach_campaign_id)
  if (error) console.error(`[Late accepters] Could not save the check for ${setting.heyreach_campaign_id}: ${error.message}`)
  const count = (o: LateOutcome) => result.people.filter((p) => p.outcome === o).length
  console.log(
    `[Late accepters] "${setting.campaign_name}" (${setting.heyreach_campaign_id}): ${result.waiting} waiting, ${count('moved')} moved, ${count('needs_you')} need a person, ${count('later')} later${result.problem ? `. ${result.problem}` : ''}`
  )
  return result
}

/** The scheduled run: every campaign it's switched on for, longest unchecked first. */
export async function runLateAccepters(opts: { budgetMs: number; client?: SupabaseClient }): Promise<{ checked: number; moved: number; skipped: number; note?: string }> {
  const deadline = Date.now() + opts.budgetMs
  const client =
    opts.client ||
    createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } })
  const { ready, settings } = await lateSettings(client)
  if (!ready) return { checked: 0, moved: 0, skipped: 0, note: 'Migration 014 has not been run.' }
  const on = settings.filter((s) => s.enabled).sort((a, b) => (a.last_checked_at || '').localeCompare(b.last_checked_at || ''))
  let checked = 0
  let moved = 0
  for (const s of on) {
    if (deadline - Date.now() < 8000) break
    const result = await runOne(client, s, deadline - 500)
    checked++
    moved += result.people.filter((p) => p.outcome === 'moved').length
  }
  return { checked, moved, skipped: on.length - checked }
}
