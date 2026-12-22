import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/server'
import { requireHeyReachAdmin } from '@/lib/heyreach-route'
import { createHeyReachWebhook, deleteHeyReachWebhook, heyReachError } from '@/lib/heyreach'
import { workspaceKey } from '@/lib/heyreach-workspaces'
import { WEBHOOK_EVENT, webhookUrl } from '@/lib/call-booking/webhook'

export const dynamic = 'force-dynamic'

// v86: admin only. Switches call booking on or off for one assigned
// campaign. Switching on creates a HeyReach webhook in the campaign's
// workspace that tells this site about every reply; switching off removes
// it. "repoint" makes a fresh webhook pointing at the site this is pressed
// on (a deploy preview for testing, then the live site after merging).

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }

const Body = z.object({
  action: z.enum(['on', 'off', 'repoint']),
  user_id: z.string().uuid(),
  heyreach_campaign_id: z.number().int().positive(),
})

interface WebhookRecord {
  id: number | null
  host: string
  created_at: string
}

export async function POST(req: NextRequest) {
  const auth = await requireHeyReachAdmin()
  if (auth.response) return auth.response
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input' }, { status: 400, ...NO_STORE })
  const { action, user_id, heyreach_campaign_id } = parsed.data
  const db = createAdminClient()

  const { data: grant, error } = await db
    .from('heyreach_campaign_access')
    .select('user_id, heyreach_campaign_id, workspace_id, campaign_name, call_booking, call_booking_webhook')
    .eq('user_id', user_id)
    .eq('heyreach_campaign_id', heyreach_campaign_id)
    .maybeSingle()
  if (error) {
    const missing = /call_booking/.test(error.message)
    return NextResponse.json({ error: missing ? 'Run migration 013 in Supabase first.' : error.message }, { status: 500, ...NO_STORE })
  }
  if (!grant) return NextResponse.json({ error: 'That campaign is not assigned to that user.' }, { status: 404, ...NO_STORE })

  const workspaceId = (grant.workspace_id as string | null) || null
  const name = (grant.campaign_name as string | null) || `Campaign ${heyreach_campaign_id}`
  const existing = (grant.call_booking_webhook as WebhookRecord | null) || null
  let apiKey: string | undefined
  try {
    apiKey = await workspaceKey(workspaceId)
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Could not read the workspace key' }, { status: 502, ...NO_STORE })
  }

  const removeOld = async (): Promise<string | null> => {
    if (!existing?.id) return null
    try {
      const reply = await deleteHeyReachWebhook(existing.id, apiKey)
      if (!reply.ok && reply.status !== 404) return `HeyReach would not remove the old webhook (${heyReachError(reply)}). Remove "ProspectIQ call booking" in HeyReach's webhook settings.`
    } catch (err) {
      return `Could not remove the old webhook: ${err instanceof Error ? err.message : err}`
    }
    return null
  }

  let warning: string | null = null
  let webhook: WebhookRecord | null = existing
  if (action === 'off') {
    warning = await removeOld()
    webhook = null
  } else {
    if (action === 'repoint' || !existing) {
      warning = await removeOld()
      const origin = req.nextUrl.origin
      try {
        const { webhookId, reply } = await createHeyReachWebhook(
          { name: `ProspectIQ call booking: ${name}`.slice(0, 100), url: webhookUrl(origin, workspaceId), eventType: WEBHOOK_EVENT, campaignIds: [heyreach_campaign_id] },
          apiKey
        )
        if (!reply.ok) {
          warning = `Switched on, but HeyReach would not create the webhook (${heyReachError(reply)}). Replies will only be picked up with "Check for new replies".`
          webhook = null
        } else {
          webhook = { id: webhookId, host: new URL(origin).host, created_at: new Date().toISOString() }
          if (!webhookId) warning = 'HeyReach made the webhook but did not return its ID, so switching off will not remove it. Remove it in HeyReach if you switch off.'
        }
      } catch (err) {
        warning = `Switched on, but the webhook could not be created (${err instanceof Error ? err.message : err}). Replies will only be picked up with "Check for new replies".`
        webhook = null
      }
    }
  }

  const { error: saveError } = await db
    .from('heyreach_campaign_access')
    .update({ call_booking: action !== 'off', call_booking_webhook: webhook })
    .eq('user_id', user_id)
    .eq('heyreach_campaign_id', heyreach_campaign_id)
  if (saveError) return NextResponse.json({ error: saveError.message }, { status: 500, ...NO_STORE })
  console.log(`[CallBooking] ${auth.user.email} switched call booking ${action === 'off' ? 'off' : 'on'} for "${name}" (${heyreach_campaign_id}), user ${user_id}${webhook ? `, webhook to ${webhook.host}` : ''}${warning ? `; ${warning}` : ''}`)
  return NextResponse.json({ ok: true, call_booking: action !== 'off', webhook, warning }, NO_STORE)
}
