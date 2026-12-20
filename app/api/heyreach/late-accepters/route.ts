import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/server'
import { requireHeyReachAdmin } from '@/lib/heyreach-route'
import { campaignProblem, getHeyReachCampaign, getHeyReachCampaignSequence, heyReachError } from '@/lib/heyreach'
import { campaignsAcrossWorkspaces, listWorkspaces, workspaceKey } from '@/lib/heyreach-workspaces'
import { isMessagesOnly, messageFieldsUsed, sequenceFromReply } from '@/lib/heyreach-sequence'
import { HEYREACH_MESSAGE_FIELDS } from '@/lib/heyreach-shared'
import { checkLateAccepters, lateSettings, runOne, tablesMissing } from '@/lib/late-accepters'

export const dynamic = 'force-dynamic'

// v87: admin only. The late accepter switch on /dashboard/heyreach.
//   check  looks and says who would be moved. Changes nothing, and works
//          before migration 014 has been run.
//   on     checks the Late Accepters campaign is fit for it, then switches on.
//          Nobody is moved until the next hourly check on the live site.
//   off    switches off. People already moved carry on getting their messages.
//   run    does the real check now, only where it's switched on.

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }
const DEADLINE_MS = 9000
const MIGRATION = 'Run migration 014 in Supabase first.'

const PostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.enum(['check', 'on']),
    heyreach_campaign_id: z.number().int().positive(),
    late_campaign_id: z.number().int().positive(),
    workspace_id: z.string().uuid().nullable(),
  }),
  z.object({ action: z.literal('off'), heyreach_campaign_id: z.number().int().positive() }),
  z.object({ action: z.literal('run'), heyreach_campaign_id: z.number().int().positive() }),
])

export async function GET() {
  const auth = await requireHeyReachAdmin()
  if (auth.response) return auth.response
  try {
    const [{ ready, settings }, { campaigns, errors }] = await Promise.all([
      lateSettings(createAdminClient()),
      listWorkspaces().then((w) => campaignsAcrossWorkspaces(w, 4000)),
    ])
    return NextResponse.json({ ready, settings, campaigns, campaignErrors: errors }, NO_STORE)
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Could not load' }, { status: 500, ...NO_STORE })
  }
}

/** Why this campaign can't take late accepters, or null when it can. */
async function lateCampaignProblem(id: number, apiKey: string | undefined): Promise<{ problem: string | null; name: string | null }> {
  const [campaign, reply] = await Promise.all([getHeyReachCampaign(id, 4000, apiKey), getHeyReachCampaignSequence(id, apiKey, 4000)])
  const problem = campaignProblem(campaign, campaign?.name || `campaign ${id}`)
  const name = campaign?.name || null
  if (problem) return { problem, name }
  if (!reply.ok) return { problem: `HeyReach couldn't give that campaign's sequence: ${heyReachError(reply)}`, name }
  const sequence = sequenceFromReply(reply.body)
  if (!isMessagesOnly(sequence)) return { problem: `"${name}" has to start with a message and have no connection request in it. These people are already connected.`, name }
  const missing = HEYREACH_MESSAGE_FIELDS.filter((f) => !messageFieldsUsed(sequence).includes(f))
  if (missing.length) return { problem: `"${name}" doesn't use ${missing.join(', ')}, so those messages would never be sent.`, name }
  return { problem: null, name }
}

export async function POST(req: NextRequest) {
  const deadline = Date.now() + DEADLINE_MS
  const auth = await requireHeyReachAdmin()
  if (auth.response) return auth.response
  const parsed = PostSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Choose both campaigns first.' }, { status: 400, ...NO_STORE })
  const body = parsed.data
  const client = createAdminClient()
  const fail = (status: number, error: string) => NextResponse.json({ error }, { status, ...NO_STORE })

  try {
    if (body.action === 'off') {
      const { error } = await client
        .from('heyreach_late_accepters')
        .update({ enabled: false, updated_at: new Date().toISOString() })
        .eq('heyreach_campaign_id', body.heyreach_campaign_id)
      if (error) return fail(tablesMissing(error.message) ? 409 : 500, tablesMissing(error.message) ? MIGRATION : error.message)
      console.log(`[Late accepters] ${auth.user.email} switched it off for campaign ${body.heyreach_campaign_id}`)
      return NextResponse.json({ ok: true }, NO_STORE)
    }

    if (body.action === 'run') {
      const { ready, settings } = await lateSettings(client)
      if (!ready) return fail(409, MIGRATION)
      const setting = settings.find((s) => s.heyreach_campaign_id === body.heyreach_campaign_id)
      if (!setting?.enabled) return fail(409, 'Switch it on for that campaign first.')
      return NextResponse.json({ ok: true, result: await runOne(client, setting, deadline) }, NO_STORE)
    }

    if (body.heyreach_campaign_id === body.late_campaign_id) return fail(400, 'Choose a different campaign for late accepters.')
    const workspace = (await listWorkspaces()).find((w) => w.id === body.workspace_id)
    if (!workspace) return fail(400, 'That HeyReach workspace is not set up in ProspectIQ.')

    if (body.action === 'check') {
      return NextResponse.json({ ok: true, result: await checkLateAccepters(client, body, { dryRun: true, deadline }) }, NO_STORE)
    }

    // ── on ──
    const { ready } = await lateSettings(client)
    if (!ready) return fail(409, MIGRATION)
    const apiKey = await workspaceKey(workspace.id)
    const [main, late] = await Promise.all([getHeyReachCampaign(body.heyreach_campaign_id, 4000, apiKey), lateCampaignProblem(body.late_campaign_id, apiKey)])
    if (!main) return fail(400, `That campaign is not in the "${workspace.name}" workspace.`)
    if (late.problem) return fail(409, late.problem)
    const { error } = await client.from('heyreach_late_accepters').upsert(
      {
        heyreach_campaign_id: body.heyreach_campaign_id,
        workspace_id: workspace.id,
        campaign_name: main.name,
        late_campaign_id: body.late_campaign_id,
        late_campaign_name: late.name,
        enabled: true,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'heyreach_campaign_id' }
    )
    if (error) return fail(500, error.message)
    console.log(`[Late accepters] ${auth.user.email} switched it on for "${main.name}" (${main.id}), into "${late.name}" (${body.late_campaign_id})`)
    return NextResponse.json({ ok: true }, NO_STORE)
  } catch (err) {
    return fail(502, err instanceof Error ? err.message : 'Could not reach HeyReach')
  }
}
