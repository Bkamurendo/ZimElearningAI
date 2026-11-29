export const dynamic = 'force-dynamic';
/**
 * GET /api/payments/poll?paymentId=xxx
 *
 * Client-side polling endpoint.
 * The upgrade page polls this every 5s while waiting for EcoCash confirmation.
 *
 * Returns:
 *   { status: 'pending' | 'paid' | 'failed' | 'cancelled', plan?: string }
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { pollPaynowStatus } from '@/lib/paynow'
import { createServiceClient } from '@/lib/supabase/service'
import { amountCovers, extractPaymentId, fulfillPayment, type PaymentRow } from '@/lib/payments/fulfill'

export async function GET(req: NextRequest) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const paymentId = req.nextUrl.searchParams.get('paymentId')
  if (!paymentId) {
    return NextResponse.json({ error: 'paymentId required' }, { status: 400 })
  }

  // Fetch payment — must belong to the requesting user
  const { data: payment } = await supabase
    .from('payments')
    .select('id, user_id, status, poll_url, plan_id, item_type, item_id, amount_usd')
    .eq('id', paymentId)
    .eq('user_id', user.id)   // ownership check
    .single()

  if (!payment) {
    return NextResponse.json({ error: 'Payment not found' }, { status: 404 })
  }

  // If already resolved in DB, return immediately
  if (payment.status === 'paid') {
    const { data: profile } = await supabase
      .from('profiles')
      .select('plan, pro_expires_at')
      .eq('id', user.id)
      .single()

    return NextResponse.json({
      status: 'paid',
      plan: profile?.plan ?? 'pro',
      proExpiresAt: profile?.pro_expires_at,
    })
  }

  if (payment.status === 'failed' || payment.status === 'cancelled') {
    return NextResponse.json({ status: payment.status })
  }

  // Status still pending in DB — proactively poll Paynow for real-time status.
  // Writes go through the service client: billing columns aren't user-writable.
  if (payment.poll_url) {
    const live = await pollPaynowStatus(payment.poll_url)
    const db = createServiceClient()

    if (live.paid) {
      // The poll URL is specific to this transaction; still cross-check what Paynow reports
      const refMismatch = live.reference && extractPaymentId(live.reference) !== payment.id
      if (refMismatch || (live.amount !== undefined && !amountCovers(live.amount, payment.amount_usd))) {
        console.error(`[payments/poll] amount mismatch for ${payment.id}: got ${live.amount}, expected ${payment.amount_usd}`)
        return NextResponse.json({ status: 'pending' })
      }
      const result = await fulfillPayment(db, payment as PaymentRow)
      if (!result.ok) {
        console.error('[payments/poll] fulfil failed:', result.reason)
        return NextResponse.json({ status: 'pending' })
      }
      return NextResponse.json({ status: 'paid', plan: result.tier ?? 'pro' })
    }

    const liveStatus = live.status.toLowerCase()
    if (liveStatus === 'cancelled' || liveStatus === 'failed') {
      await db.from('payments').update({ status: liveStatus }).eq('id', payment.id).neq('status', 'paid')
      return NextResponse.json({ status: liveStatus })
    }
  }

  return NextResponse.json({ status: 'pending' })
}
