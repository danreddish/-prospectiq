import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { googleCalendarConfigured, googleConsentUrl } from '@/lib/google-calendar'

export const dynamic = 'force-dynamic'

// v86: sends the signed-in adviser to Google to connect their calendar.

export async function GET(req: NextRequest) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const back = new URL('/dashboard/settings', req.nextUrl.origin)
  if (!user) return NextResponse.redirect(new URL('/auth/login', req.nextUrl.origin))
  if (!googleCalendarConfigured()) {
    back.searchParams.set('calendar', 'not_set_up')
    return NextResponse.redirect(back)
  }
  return NextResponse.redirect(googleConsentUrl(user.id, req.nextUrl.origin, user.email))
}
