import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { voiceSampleFrom } from '@/lib/voice'
import { researchContext } from '@/lib/deep-research/state'
import { writeHeyReachMessages } from '@/lib/ai-engine'
import { canonicalProfileUrl, linkedInProfileSlug } from '@/lib/linkedin'
import {
  requireHeyReachSender,
  maySendInto,
  loadTestProspect,
  mergedServiceProfile,
  approvalHash,
  saveHeyReachIf,
} from '@/lib/heyreach-route'
import { getHeyReachCampaign, campaignProblem, addLeadToHeyReach, getCampaignLeads } from '@/lib/heyreach'
import { normaliseStatus } from '@/lib/heyreach-pipeline'
import { workspaceKey } from '@/lib/heyreach-workspaces'
import {
  HEYREACH_MESSAGE_FIELDS,
  pushProblems,
  type HeyReachChange,
  type HeyReachChangeRecord,
  type HeyReachMessages,
  type HeyReachState,
} from '@/lib/heyreach-shared'

// v85: change the messages for someone already in HeyReach.
//
// Before v85 a person was locked once pushed. Now their four messages can be
// rewritten or edited as a "change" that sits beside the sent ones, approved
// like any new message, then sent to HeyReach, which updates the lead it
// already holds. The person stays "pushed" the whole time, so nothing else
// (the exclusions, the push route, the pipeline) treats them as new.
//
// Rules:
// - Only for someone ProspectIQ pushed and HeyReach accepted.
// - The change is approved with its own fingerprint; sending refuses if the
//   names, profile or new messages moved since.
// - Before sending, HeyReach is asked whether the person is still live in the
//   campaign (pending, in sequence or paused). Someone removed, failed or
//   finished is refused, because re-adding them would start a new sequence
//   and send a second connection request.
// - HeyReach must answer "updated". If it answers "added" anyway, that's
//   recorded and shown, not hidden.
// - Messages HeyReach has already sent can't be unsent: only the steps still
//   to come use the new text.

const Msgs = z.object(
  Object.fromEntries(HEYREACH_MESSAGE_FIELDS.map((f) => [f, z.string().max(8000).optional()])) as Record<
    (typeof HEYREACH_MESSAGE_FIELDS)[number],
    z.ZodOptional<z.ZodString>
  >
)

const Schema = z.object({
  campaign_id: z.string().uuid(),
  prospect_id: z.string().uuid(),
  action: z.enum(['start', 'write', 'save', 'approve', 'cancel', 'send']),
  part: z.union([z.literal(1), z.literal(2)]).optional(),
  msgs: Msgs.optional(),
})

const DEADLINE_MS = 9000
const SAVE_RESERVE_MS = 800
/** Lead statuses in a campaign where HeyReach still has steps to run. */
const LIVE_STATUSES = new Set(['pending', 'insequence', 'paused'])

export async function POST(req: NextRequest) {
  const startedAt = Date.now()
  const left = () => DEADLINE_MS - (Date.now() - startedAt)
  const auth = await requireHeyReachSender()
  if (auth.response) return auth.response

  const parsed = Schema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input' }, { status: 400 })
  const { campaign_id, prospect_id, action, part, msgs } = parsed.data

  const loaded = await loadTestProspect(auth.supabase, auth.user.id, campaign_id, prospect_id)
  if (loaded.response) return loaded.response
  const { prospect, campaign, profile } = loaded
  const userId = auth.user.id
  const state: HeyReachState = prospect.heyreach || {}
  const reply = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status })
  const plain = (detail: string) => (auth.admin ? detail : 'Something went wrong reaching your LinkedIn campaign. Try again in a minute.')

  if (state.status !== 'pushed' || state.push?.outcome !== 'accepted') {
    return reply(409, { error: 'Only people already in HeyReach can have their messages changed here.', heyreach: state })
  }
  // The person stays "pushed"; a save only lands if nothing pushed or changed status meanwhile.
  const save = (next: HeyReachState) => saveHeyReachIf(prospect.id, userId, ['pushed'], next)
  const change = state.change

  // ── Start: copy the sent messages to edit ──
  if (action === 'start') {
    if (change) return reply(200, { ok: true, heyreach: state })
    const next: HeyReachState = { ...state, change: { msgs: { ...state.msgs }, status: 'draft' } }
    if (!(await save(next))) return reply(409, { error: 'This person changed in the meantime. Reload the page.' })
    return reply(200, { ok: true, heyreach: next })
  }

  // ── Cancel: drop the change, keep what HeyReach has ──
  if (action === 'cancel') {
    const next: HeyReachState = { ...state, change: undefined }
    if (!(await save(next))) return reply(409, { error: 'This person changed in the meantime. Reload the page.' })
    return reply(200, { ok: true, heyreach: next })
  }

  // ── Write: Claude rewrites the change, in two parts like new messages ──
  if (action === 'write') {
    if (!part) return reply(400, { error: 'Invalid input' })
    if (prospect.status !== 'completed') return reply(409, { error: 'Research this prospect first.' })
    if (part === 2 && !(change?.msgs?.msg_1 && change?.msgs?.msg_2)) return reply(409, { error: 'Write msg_1 and msg_2 first.' })
    try {
      const work = writeHeyReachMessages(
        {
          name: prospect.name,
          first_name: state.first_name,
          role: prospect.role || undefined,
          company: prospect.company || undefined,
          location: prospect.location || undefined,
          headline: prospect.headline || null,
        },
        researchContext(prospect.research_notes, prospect.key_trigger, prospect.deep_research),
        {
          niche: campaign.niche || profile?.niche || 'Wealth management',
          senderName: campaign.sender_name || profile?.sender_name || 'Financial Advisor',
          serviceProfile: mergedServiceProfile(campaign, profile),
          customInstructions: campaign.custom_instructions || null,
          voiceSample: voiceSampleFrom(profile?.service_profile),
        },
        part,
        part === 2 ? { msg_1: change?.msgs?.msg_1, msg_2: change?.msgs?.msg_2 } : null,
        { timeoutMs: left() - SAVE_RESERVE_MS }
      )
      work.catch(() => {})
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('Writing the messages took too long. Please try again.')), Math.max(left(), 0))
      })
      const written = await Promise.race([work, deadline]).finally(() => clearTimeout(timer))
      // Part 1 starts the new set from the sent messages; part 2 adds to it.
      const base = part === 1 ? { ...state.msgs } : { ...change?.msgs }
      const next: HeyReachState = { ...state, change: { msgs: { ...base, ...written }, status: 'draft' } }
      if (!(await save(next))) return reply(409, { error: 'This person changed while the messages were being written. Reload the page.' })
      console.log(`[HeyReach] Change part ${part} for ${prospect.name} done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
      return reply(200, { ok: true, heyreach: next })
    } catch (err) {
      return reply(502, { error: err instanceof Error ? err.message : 'Writing the messages failed' })
    }
  }

  if (!change) return reply(409, { error: 'Start a change first.', heyreach: state })

  // ── Save: edits as typed; any edit needs a fresh approval ──
  if (action === 'save') {
    if (!msgs) return reply(400, { error: 'Invalid input' })
    const merged = { ...change.msgs, ...Object.fromEntries(Object.entries(msgs).filter(([, v]) => v !== undefined)) }
    const next: HeyReachState = { ...state, change: { msgs: merged, status: 'draft' } }
    if (!(await save(next))) return reply(409, { error: 'This person changed in the meantime. Reload the page.' })
    return reply(200, { ok: true, heyreach: next })
  }

  const withChange: HeyReachState = { ...state, msgs: change.msgs }

  // ── Approve ──
  if (action === 'approve') {
    if (msgs) {
      change.msgs = { ...change.msgs, ...Object.fromEntries(Object.entries(msgs).filter(([, v]) => v !== undefined)) }
      withChange.msgs = change.msgs
    }
    const problems = pushProblems(withChange)
    if (problems.length > 0) return reply(422, { error: `Can't approve yet. Missing: ${problems.join(', ')}.`, problems })
    if (HEYREACH_MESSAGE_FIELDS.every((f) => (change.msgs[f] || '').trim() === (state.msgs?.[f] || '').trim())) {
      return reply(422, { error: "These are the same messages HeyReach already has. Change something first, or cancel." })
    }
    const approved: HeyReachChange = { msgs: change.msgs, status: 'approved', approved_at: new Date().toISOString(), approved_hash: approvalHash(withChange) }
    const next: HeyReachState = { ...state, change: approved }
    if (!(await save(next))) return reply(409, { error: 'This person changed in the meantime. Reload the page.' })
    console.log(`[HeyReach] Change approved for ${prospect.name}`)
    return reply(200, { ok: true, heyreach: next })
  }

  // ── Send: update the lead HeyReach already holds ──
  if (change.status !== 'approved' || !change.approved_hash || change.approved_hash !== approvalHash(withChange)) {
    return reply(409, { error: 'Approve the new messages before sending them.', heyreach: state })
  }
  const problems = pushProblems(withChange)
  if (problems.length > 0) return reply(422, { error: `Not sent. Missing: ${problems.join(', ')}.`, heyreach: state })
  const profileUrl = canonicalProfileUrl(state.profile_url)
  if (!profileUrl || linkedInProfileSlug(profileUrl) !== linkedInProfileSlug(state.push.sent_lead?.profileUrl as string | undefined)) {
    return reply(409, { error: "The profile doesn't match the one sent to HeyReach, so nothing was sent.", heyreach: state })
  }

  // Same campaign and workspace the person went into.
  const campaignIdInHeyReach = state.push.heyreach_campaign_id
  const workspaceId = state.push.heyreach_workspace_id ?? state.push_target?.workspace_id ?? null
  if (!maySendInto(auth.grants, campaignIdInHeyReach, workspaceId)) {
    return reply(403, { error: "You can't send into that campaign any more. Ask for access first.", heyreach: state })
  }
  let apiKey: string | undefined
  try {
    apiKey = await workspaceKey(workspaceId)
  } catch (err) {
    return reply(503, { error: plain(err instanceof Error ? err.message : 'Could not read the HeyReach key.'), heyreach: state })
  }
  if (!apiKey && !process.env.HEYREACH_API_KEY) return reply(503, { error: 'HEYREACH_API_KEY is not set in Netlify yet.', heyreach: state })

  const fail = async (status: number, error: string) => {
    const next: HeyReachState = { ...state, change: { ...change, error } }
    await save(next).catch(() => false)
    return reply(status, { error, heyreach: next })
  }

  // HeyReach is sometimes slow (GetById took over 2.5s in testing), so a
  // timeout before the update is said plainly: nothing was sent.
  const slow = (detail: string) => (auth.admin ? detail : "HeyReach was slow to answer, so nothing was sent. Try again in a minute.")
  let heyCampaign
  try {
    heyCampaign = await getHeyReachCampaign(campaignIdInHeyReach, 3500, apiKey)
  } catch (err) {
    return await fail(502, slow(err instanceof Error ? err.message : 'Could not reach HeyReach.'))
  }
  const problem = campaignProblem(heyCampaign, heyCampaign?.name || `campaign ${campaignIdInHeyReach}`)
  if (problem || !heyCampaign) return await fail(409, auth.admin ? problem || 'HeyReach campaign not found.' : "Your LinkedIn campaign isn't running, so nothing was sent.")

  // Is the person still live in that campaign? Re-adding someone removed would start them again.
  const slug = linkedInProfileSlug(profileUrl)
  let found: { campaignStatus: string | null } | undefined
  try {
    // Leave at least 3s for the update itself.
    const { leads, truncated } = await getCampaignLeads(heyCampaign.id, { maxLeads: 1000, deadline: Date.now() + Math.min(4500, left() - 3000), apiKey })
    found = leads.find((l) => linkedInProfileSlug(l.profileUrl) === slug)
    if (!found && truncated) return await fail(503, "Couldn't check the whole campaign in time, so nothing was sent. Try again.")
  } catch (err) {
    return await fail(502, slow(`Could not read the campaign's leads: ${err instanceof Error ? err.message : err}`))
  }
  if (!found) return await fail(409, "This person isn't in the HeyReach campaign any more, so nothing was sent.")
  const live = normaliseStatus(found.campaignStatus)
  if (!LIVE_STATUSES.has(live)) {
    return await fail(
      409,
      live === 'failed'
        ? 'HeyReach shows this person as removed or failed in the campaign, so nothing was sent. Sending would start them again.'
        : 'HeyReach has finished this person\'s sequence, so there are no messages left to change.'
    )
  }

  if (left() < 2500) return await fail(503, 'Not enough time left in this request. Try again.')
  const messages = Object.fromEntries(HEYREACH_MESSAGE_FIELDS.map((f) => [f, (change.msgs[f] || '').trim()])) as HeyReachMessages
  let result: Awaited<ReturnType<typeof addLeadToHeyReach>>
  try {
    result = await addLeadToHeyReach(
      heyCampaign.id,
      state.push.linkedin_account_id || heyCampaign.accountIds[0],
      {
        firstName: state.first_name!.trim(),
        lastName: state.last_name!.trim(),
        profileUrl,
        companyName: prospect.company,
        position: prospect.role,
        location: prospect.location,
        messages,
      },
      Math.min(5000, left() - 800),
      apiKey
    )
  } catch (err) {
    // An update only rewrites the text, so sending it again is safe.
    return await fail(504, `HeyReach didn't answer in time (${err instanceof Error ? err.message : err}). It may have taken the change. Sending again is safe.`)
  }
  if (result.reply.status >= 500) return await fail(504, `HeyReach returned a server error (${result.reply.status}). Sending again is safe.`)

  const ok = result.reply.ok && result.failed === 0 && result.added + result.updated >= 1
  if (!ok) {
    return await fail(502, `HeyReach didn't take the change (HTTP ${result.reply.status}: added ${result.added}, updated ${result.updated}, failed ${result.failed}).`)
  }
  const record: HeyReachChangeRecord = {
    at: new Date().toISOString(),
    previous_msgs: { ...state.msgs },
    msgs: { ...messages },
    heyreach_campaign_id: heyCampaign.id,
    response: { status: result.reply.status, ms: result.reply.ms, added: result.added, updated: result.updated, failed: result.failed, body: result.reply.body },
    outcome: result.updated >= 1 && result.added === 0 ? 'updated' : 'added',
  }
  const next: HeyReachState = {
    ...state,
    msgs: { ...messages },
    change: undefined,
    changes: [...(state.changes || []), record],
  }
  const saved = await save(next).catch(() => false)
  console.log(
    `[HeyReach] Change for ${prospect.name}: ${record.outcome} (HTTP ${result.reply.status}, added ${result.added}, updated ${result.updated}) at ${((Date.now() - startedAt) / 1000).toFixed(1)}s${saved ? '' : ' (not saved)'}`
  )
  const warning =
    record.outcome === 'added'
      ? 'HeyReach took this as a new lead rather than updating the one it had. Check the campaign in HeyReach.'
      : undefined
  return reply(200, { ok: true, warning, heyreach: next })
}
