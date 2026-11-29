export const dynamic = 'force-dynamic';
/**
 * GET /api/payments/flutterwave/verify
 *
 * Flutterwave redirects the browser here after the user completes (or cancels) payment.
 * Query params from Flutterwave: transaction_id, tx_ref, status
 * Our own param: paymentId (the DB row UUID we appended to the redirect URL)
 *
 * This route verifies the transaction with Flutterwave's API, updates the DB,
 * upgrades the user to Pro if paid, then redirects the browser to the upgrade page.
 */

import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { amountCovers, extractPaymentId, fulfillPayment, PAYMENT_COLUMNS, type PaymentRow } from '@/lib/payments/fulfill'
import { verifyFlutterwavePayment } from '@/lib/flutterwave'

export async function GET(req: NextRequest) {
  const base = process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000'
  const params = req.nextUrl.searchParams

  const transactionId = params.get('transaction_id')
  const flwStatus     = params.get('status')          // 'successful' | 'cancelled' | 'failed'
  const paymentId     = params.get('paymentId')       // our DB UUID

  if (!paymentId) {
    return NextResponse.redirect(`${base}/student/upgrade?flw=error`)
  }

  // This is a browser redirect anyone can forge, so nothing below trusts the
  // query string: success is only granted after Flutterwave confirms a
  // transaction whose tx_ref belongs to THIS payment and covers its amount.
  const db = createServiceClient()
  const { data: payment } = await db
    .from('payments').select(PAYMENT_COLUMNS).eq('id', paymentId).single() as { data: PaymentRow | null }

  if (!payment) {
    return NextResponse.redirect(`${base}/student/upgrade?flw=error`)
  }
  if (payment.status === 'paid') {
    return NextResponse.redirect(`${base}/student/upgrade?flw=paid`)
  }

  if (flwStatus === 'cancelled' || !transactionId) {
    // Don't mutate the row on an unverified redirect; it stays pending.
    return NextResponse.redirect(`${base}/student/upgrade?flw=${flwStatus === 'cancelled' ? 'cancelled' : 'error'}`)
  }

  const verification = await verifyFlutterwavePayment(transactionId)

  if (!verification.success || !verification.paid) {
    console.error('[flutterwave/verify] Verification failed:', verification.error)
    return NextResponse.redirect(`${base}/student/upgrade?flw=failed`)
  }

  if (extractPaymentId(verification.txRef) !== payment.id) {
    console.error(`[flutterwave/verify] tx_ref ${verification.txRef} does not belong to payment ${payment.id}`)
    return NextResponse.redirect(`${base}/student/upgrade?flw=failed`)
  }

  if (!amountCovers(verification.amount, payment.amount_usd)) {
    console.error(`[flutterwave/verify] amount mismatch for ${payment.id}: got ${verification.amount}, expected ${payment.amount_usd}`)
    return NextResponse.redirect(`${base}/student/upgrade?flw=failed`)
  }

  const result = await fulfillPayment(db, payment, { gatewayReference: verification.txRef })
  if (!result.ok) {
    console.error('[flutterwave/verify] fulfil failed:', result.reason)
    return NextResponse.redirect(`${base}/student/upgrade?flw=error`)
  }

  return NextResponse.redirect(`${base}/student/upgrade?flw=paid`)
}
