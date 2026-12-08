import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { disconnectGoogleCalendar, googleCalendarStatus } from '@/lib/google-calendar'

export const dynamic = 'force-dynamic'

// v86: removes the signed-in adviser's Google Calendar connection.

export async function POST() {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  try {
    await disconnectGoogleCalendar(user.id)
    return NextResponse.json({ ok: true, google: await googleCalendarStatus(user.id) })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Could not disconnect' }, { status: 500 })
  }
}
