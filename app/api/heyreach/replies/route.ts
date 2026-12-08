import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getChatroom } from '@/lib/heyreach'
import { workspaceKey } from '@/lib/heyreach-workspaces'
import { payloadShape, readWebhook, verifyWebhookToken } from '@/lib/call-booking/webhook'
import { checkForReplies, enabledGrants, processConversation, prospectsFor } from '@/lib/call-booking/process'

export const dynamic = 'force-dynamic'

// v86: HeyReach's "every reply received" webhook, one per workspace with
// call booking on (created from /dashboard/heyreach). Public, so the token
// in the URL is checked first. It answers 200 even when it can't do
// anything, so HeyReach keeps sending; "Check for new replies" on the
// pipeline page catches anything missed.

const DEADLINE_MS = 9000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function POST(req: NextRequest) {
  const startedAt = Date.now()
  const deadline = startedAt + DEADLINE_MS
  const params = new URL(req.url).searchParams
  const ws = params.get('ws') || ''
  if (!(ws === 'main' || UUID.test(ws)) || !verifyWebhookToken(ws, params.get('token') || '')) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const workspaceId = ws === 'main' ? null : ws
  const body = await req.json().catch(() => null)
  const ids = readWebhook(body)
  console.log(
    `[Replies] Webhook for ${ws}: event ${ids.eventType || '?'}, conversation ${ids.conversationId ? 'found' : 'missing'}, account ${ids.accountId ?? 'missing'}, campaigns ${ids.campaignIds.join(',') || 'none'}`
  )
  if (!ids.conversationId || !ids.accountId) console.log(`[Replies] Payload shape: ${JSON.stringify(payloadShape(body)).slice(0, 1500)}`)

  const admin = createAdminClient()
  const grants = await enabledGrants(admin, { workspaceId })
  if (grants.length === 0) return NextResponse.json({ ok: true, skipped: 'Call booking is not switched on in this workspace' })
  const relevant = ids.campaignIds.length ? grants.filter((g) => ids.campaignIds.includes(g.campaignId)) : grants
  if (relevant.length === 0) return NextResponse.json({ ok: true, skipped: 'Call booking is not switched on for this campaign' })

  try {
    const apiKey = await workspaceKey(workspaceId)
    const found = ids.conversationId && ids.accountId ? await getChatroom(ids.accountId, ids.conversationId, apiKey, 3500).catch(() => null) : null
    if (found) {
      const conv = { ...found, linkedInAccountId: found.linkedInAccountId ?? ids.accountId }
      const prospects = await prospectsFor(admin, Array.from(new Set(grants.map((g) => g.userId))))
      let result = await processConversation({ admin, workspaceId, conv, grants, prospects, hintCampaignIds: ids.campaignIds, deadline })
      if (result.outcome === 'no_reply' && deadline - Date.now() > 7000) {
        // The webhook can arrive before the reply shows in the inbox. Look once more.
        await new Promise((r) => setTimeout(r, 1500))
        const again = await getChatroom(ids.accountId as number, ids.conversationId as string, apiKey, 3000).catch(() => null)
        if (again) result = await processConversation({ admin, workspaceId, conv: { ...again, linkedInAccountId: again.linkedInAccountId ?? ids.accountId }, grants, prospects, hintCampaignIds: ids.campaignIds, deadline })
      }
      console.log(`[Replies] ${result.outcome}${result.detail ? `: ${result.detail}` : ''} in ${Date.now() - startedAt}ms`)
      return NextResponse.json({ ok: true, outcome: result.outcome })
    }
    // Couldn't pin down the conversation: look through the campaigns instead.
    const result = await checkForReplies({ admin, grants: relevant, deadline, maxNew: 2 })
    console.log(`[Replies] Looked through the campaign: ${result.read} read, ${result.toApprove} to approve${result.problems.length ? `; ${result.problems.join('; ')}` : ''} in ${Date.now() - startedAt}ms`)
    return NextResponse.json({ ok: true, read: result.read })
  } catch (err) {
    console.error(`[Replies] Failed after ${Date.now() - startedAt}ms: ${err instanceof Error ? err.message : err}`)
    return NextResponse.json({ ok: false })
  }
}
