import { NextResponse } from 'next/server'
import { createAdminClient, createClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import { checkForReplies, enabledGrants } from '@/lib/call-booking/process'

export const dynamic = 'force-dynamic'

// v86: "Check for new replies". Looks through the latest conversations in
// the campaigns with call booking on and reads any reply not read yet. A
// few per press, inside Netlify's time limit; "more" says to press again
// (the page does that by itself).

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }
const DEADLINE_MS = 8500

export async function POST() {
  const deadline = Date.now() + DEADLINE_MS
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401, ...NO_STORE })
  const admin = isAdmin(user.email)
  const db = createAdminClient()
  const grants = await enabledGrants(db, admin ? {} : { userId: user.id })
  if (grants.length === 0) return NextResponse.json({ error: 'Call booking is not switched on for your campaigns.' }, { status: 404, ...NO_STORE })
  try {
    const result = await checkForReplies({ admin: db, grants, deadline, maxNew: 3 })
    console.log(`[CallBooking] Check by ${admin ? 'admin' : user.id}: ${result.read} read, ${result.toApprove} to approve${result.more ? ', more to do' : ''}${result.problems.length ? `; ${result.problems.join('; ')}` : ''}`)
    return NextResponse.json({ ok: true, ...result, problems: admin ? result.problems : result.problems.length ? ['Some replies could not be read just now. Try again in a minute.'] : [] }, NO_STORE)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[CallBooking] Check failed: ${message}`)
    return NextResponse.json({ error: admin ? message : 'Could not check for replies just now. Try again in a minute.' }, { status: 502, ...NO_STORE })
  }
}
