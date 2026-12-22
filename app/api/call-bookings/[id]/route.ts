import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAdminClient, createClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import { approveBooking, loadBooking, slotFromLocal } from '@/lib/call-booking/process'
import { bookingSettingsFrom } from '@/lib/call-booking/types'

export const dynamic = 'force-dynamic'

// v86: approve or dismiss one call. Approving makes the calendar event (when
// there is a time to book) and sends the LinkedIn message. The adviser whose
// campaign it is, or an admin, may decide.

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }

const Body = z.object({
  action: z.enum(['approve', 'dismiss']),
  message: z.string().max(1900).optional(),
  // The call time, "YYYY-MM-DDTHH:mm" in the adviser's time zone (Google mode).
  booking_time_local: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).nullable().optional(),
  invite_email: z.string().email().max(200).nullable().optional(),
  send_invite: z.boolean().optional(),
})

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401, ...NO_STORE })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Check the message and email, then try again.' }, { status: 400, ...NO_STORE })
  if (!/^[0-9a-f-]{36}$/i.test(params.id)) return NextResponse.json({ error: 'Not found' }, { status: 404, ...NO_STORE })

  const db = createAdminClient()
  const booking = await loadBooking(db, params.id)
  const admin = isAdmin(user.email)
  if (!booking || (!admin && booking.user_id !== user.id)) return NextResponse.json({ error: 'Not found' }, { status: 404, ...NO_STORE })

  if (parsed.data.action === 'dismiss') {
    const { data, error } = await db
      .from('call_bookings')
      .update({ status: 'dismissed', decided_by: user.id, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', booking.id)
      .or(`status.in.(to_approve,failed),and(status.eq.sending,updated_at.lt."${new Date(Date.now() - 2 * 60 * 1000).toISOString()}")`)
      .select('id')
      .maybeSingle()
    if (error) return NextResponse.json({ error: error.message }, { status: 500, ...NO_STORE })
    if (!data) return NextResponse.json({ error: 'This has already been sent or dismissed. Refresh the page.' }, { status: 409, ...NO_STORE })
    console.log(`[CallBooking] ${admin ? 'Admin' : user.id} dismissed ${booking.lead_name} (${booking.id})`)
    return NextResponse.json({ ok: true }, NO_STORE)
  }

  let bookingTime = null
  if (parsed.data.booking_time_local && booking.mode === 'google') {
    const { data: profile } = await db.from('profiles').select('booking_settings').eq('id', booking.user_id).maybeSingle()
    const s = bookingSettingsFrom(profile?.booking_settings)
    bookingTime = slotFromLocal(parsed.data.booking_time_local, s.minutes, s.timezone)
    if (!bookingTime) return NextResponse.json({ error: 'That date and time does not exist. Pick another.' }, { status: 400, ...NO_STORE })
  }

  const result = await approveBooking({
    admin: db,
    booking,
    actorId: user.id,
    message: parsed.data.message ?? booking.draft ?? '',
    bookingTime,
    inviteEmail: parsed.data.invite_email !== undefined ? parsed.data.invite_email : booking.lead_email,
    sendInvite: parsed.data.send_invite !== false,
  })
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status, ...NO_STORE })
  return NextResponse.json({ ok: true, booking: result.booking }, NO_STORE)
}
