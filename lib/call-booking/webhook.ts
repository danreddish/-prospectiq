// v86: the HeyReach reply webhook. Server only.
//
// HeyReach posts to /api/heyreach/replies?ws=<workspace>&token=<token> on
// every reply in a campaign with call booking on. The token is an HMAC of
// the workspace made with the service key, so each workspace has its own
// and nothing new needs storing. HeyReach doesn't publish the webhook's
// exact fields, so the IDs are looked for under the names seen in its API.
// The webhook is only a nudge: the conversation is always read back from
// HeyReach with the workspace's own key before anything is done.

import { createHmac, timingSafeEqual } from 'crypto'

export const WEBHOOK_PATH = '/api/heyreach/replies'
export const WEBHOOK_EVENT = 'EVERY_MESSAGE_REPLY_RECEIVED'

/** 'main' for the main workspace, else the workspace's id. */
export function workspaceParam(workspaceId: string | null): string {
  return workspaceId ?? 'main'
}

export function webhookToken(ws: string): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('ProspectIQ is missing its service key')
  return createHmac('sha256', key).update(`heyreach-replies:${ws}`).digest('hex').slice(0, 40)
}

export function verifyWebhookToken(ws: string, token: string): boolean {
  try {
    const expected = Buffer.from(webhookToken(ws))
    const given = Buffer.from(token || '')
    return expected.length === given.length && timingSafeEqual(expected, given)
  } catch {
    return false
  }
}

export function webhookUrl(origin: string, workspaceId: string | null): string {
  const ws = workspaceParam(workspaceId)
  return `${origin}${WEBHOOK_PATH}?ws=${encodeURIComponent(ws)}&token=${webhookToken(ws)}`
}

export interface WebhookIds {
  conversationId: string | null
  accountId: number | null
  campaignIds: number[]
  eventType: string | null
  leadProfileUrl: string | null
}

const keyName = (k: string) => k.toLowerCase().replace(/[^a-z]/g, '')

function positiveInt(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN
  return Number.isInteger(n) && n > 0 ? n : null
}

/** The IDs we need, wherever HeyReach put them in the payload. */
export function readWebhook(body: unknown): WebhookIds {
  const out: WebhookIds = { conversationId: null, accountId: null, campaignIds: [], eventType: null, leadProfileUrl: null }
  const campaigns = new Set<number>()

  const visit = (node: unknown, parent: string, depth: number) => {
    if (depth > 5 || node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 50)) {
        if (parent === 'campaignids') {
          const id = positiveInt(item)
          if (id) campaigns.add(id)
        } else {
          visit(item, parent, depth + 1)
        }
      }
      return
    }
    if (typeof node !== 'object') return
    for (const [rawKey, value] of Object.entries(node as Record<string, unknown>)) {
      const k = keyName(rawKey)
      if (value && typeof value === 'object') {
        visit(value, k, depth + 1)
        continue
      }
      if (!out.conversationId && typeof value === 'string' && value.trim()) {
        if (['conversationid', 'chatroomid', 'threadid'].includes(k) || (k === 'id' && ['conversation', 'chatroom'].includes(parent))) {
          out.conversationId = value.trim()
        }
      }
      if (!out.accountId) {
        const isAccountKey = ['linkedinaccountid', 'senderaccountid', 'senderid', 'accountid'].includes(k)
        const isAccountObject = k === 'id' && ['sender', 'linkedinaccount', 'account', 'senderaccount'].includes(parent)
        if (isAccountKey || isAccountObject) out.accountId = positiveInt(value)
      }
      if (k === 'campaignid' || (k === 'id' && parent === 'campaign')) {
        const id = positiveInt(value)
        if (id) campaigns.add(id)
      }
      if (!out.eventType && depth === 0 && ['eventtype', 'event', 'type'].includes(k) && typeof value === 'string') out.eventType = value
      if (!out.leadProfileUrl && k === 'profileurl' && ['lead', 'correspondent', 'correspondentprofile', 'leadprofile'].includes(parent) && typeof value === 'string') {
        out.leadProfileUrl = value
      }
    }
  }
  visit(body, '', 0)
  out.campaignIds = Array.from(campaigns)
  return out
}

/** The shape of a payload with no values, for the logs (no message text). */
export function payloadShape(body: unknown, depth = 0): unknown {
  if (depth > 3) return '…'
  if (Array.isArray(body)) return body.length ? [payloadShape(body[0], depth + 1)] : []
  if (body && typeof body === 'object') {
    return Object.fromEntries(Object.entries(body as Record<string, unknown>).slice(0, 40).map(([k, v]) => [k, payloadShape(v, depth + 1)]))
  }
  return body === null ? null : typeof body
}
