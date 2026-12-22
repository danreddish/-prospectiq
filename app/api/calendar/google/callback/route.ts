import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { bookingSettingsFrom } from '@/lib/call-booking/types'
import { connectGoogleCalendar, verifyGoogleState } from '@/lib/google-calendar'

export const dynamic = 'force-dynamic'

// v86: Google sends the adviser back here after they allow (or refuse)
// calendar access. The state must be one we made for this same signed-in
// user in the last 15 minutes.

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams
  const back = new URL('/dashboard/settings', req.nextUrl.origin)
  back.hash = 'call-booking'
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.redirect(new URL('/auth/login', req.nextUrl.origin))

  const fail = (message: string) => {
    back.searchParams.set('calendar', 'error')
    back.searchParams.set('calendar_message', message.slice(0, 300))
    return NextResponse.redirect(back)
  }
  if (params.get('error')) return fail(params.get('error') === 'access_denied' ? 'Google Calendar was not connected: access was not allowed.' : `Google said: ${params.get('error')}`)
  const code = params.get('code')
  if (!code || !verifyGoogleState(params.get('state') || '', user.id)) return fail('That link has expired. Press Connect Google Calendar again.')

  try {
    await connectGoogleCalendar(user.id, code, req.nextUrl.origin)
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Could not connect Google Calendar.')
  }
  // Connecting the calendar means they want it used.
  const { data: profile } = await supabase.from('profiles').select('booking_settings').eq('id', user.id).single()
  await supabase.from('profiles').update({ booking_settings: { ...bookingSettingsFrom(profile?.booking_settings), mode: 'google' } }).eq('id', user.id)
  back.searchParams.set('calendar', 'connected')
  return NextResponse.redirect(back)
}
