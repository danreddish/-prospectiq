// Moves people who accepted after their LinkedIn sequence ended into the
// client's Late Accepters campaign (v87). Hourly on weekdays; the schedule is
// set in netlify.toml. Only touches campaigns Dan has switched it on for on
// /dashboard/heyreach. Scheduled functions only run on published production
// deploys, so a deploy preview never moves anyone by itself.
// Static, relative imports only.

import { runLateAccepters } from '../../lib/late-accepters'

export default async (): Promise<Response> => {
  try {
    // Scheduled functions may run for 30 seconds (API routes get 10).
    const result = await runLateAccepters({ budgetMs: 26000 })
    return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Late accepter check failed'
    console.error('[late-accepters] error:', message)
    return new Response(JSON.stringify({ error: message }), { status: 500, headers: { 'Content-Type': 'application/json' } })
  }
}
