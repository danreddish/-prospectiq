// What counts as "approved" for a person's LinkedIn messages. Split out of
// heyreach-route.ts (v87) so the late accepter job can use it too.
//
// Relative imports only: this file is also bundled by Netlify's function
// bundler, which does not read the "@/" path alias from tsconfig.

import { createHash } from 'crypto'
import { linkedInProfileSlug } from './linkedin'
import { HEYREACH_MESSAGE_FIELDS, type HeyReachMessages, type HeyReachState } from './heyreach-shared'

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

function sameMessages(a: Partial<HeyReachMessages> | null | undefined, b: HeyReachMessages): boolean {
  return !!a && HEYREACH_MESSAGE_FIELDS.every((f) => (a[f] || '').trim() === b[f])
}

/**
 * v87: the four messages this person was approved for, or null if the ones
 * saved now aren't the ones that were approved. They count as approved when
 * they match the approval fingerprint, the text HeyReach was sent, or the
 * last rewrite HeyReach took (the "Change messages" button).
 */
export function approvedMessages(state: HeyReachState): HeyReachMessages | null {
  const msgs = Object.fromEntries(HEYREACH_MESSAGE_FIELDS.map((f) => [f, (state.msgs?.[f] || '').trim()])) as HeyReachMessages
  if (HEYREACH_MESSAGE_FIELDS.some((f) => !msgs[f])) return null
  if (state.approved_hash && state.approved_hash === approvalHash(state)) return msgs

  const changes = (state as { changes?: { msgs?: Partial<HeyReachMessages> }[] }).changes
  if (Array.isArray(changes) && changes.length) return sameMessages(changes[changes.length - 1]?.msgs, msgs) ? msgs : null

  const fields = state.push?.sent_lead?.customUserFields
  if (!Array.isArray(fields)) return null
  const sent = Object.fromEntries((fields as { name?: unknown; value?: unknown }[]).map((f) => [String(f?.name), typeof f?.value === 'string' ? f.value : ''])) as Partial<HeyReachMessages>
  return sameMessages(sent, msgs) ? msgs : null
}
