export const dynamic = 'force-dynamic';
/**
 * POST /api/payments/callback
 *
 * Server-to-server webhook from Paynow. Paynow posts a URL-encoded body when a
 * payment status changes. The hash in the body is the authentication.
 *
 * There is no user session on this request, so it must use the service-role
 * client — with the cookie client, RLS hides the payment row and nothing is
 * ever upgraded.
 */

import { NextRequest, NextResponse } from 'next/server'
import { parsePaynowCallback, PAYNOW_PAID_STATUSES } from '@/lib/paynow'
import { createServiceClient } from '@/lib/supabase/service'
import { amountCovers, extractPaymentId, fulfillPayment, PAYMENT_COLUMNS, type PaymentRow } from '@/lib/payments/fulfill'

const OK = () => new NextResponse('OK', { status: 200 })

export async function POST(req: NextRequest) {
  const raw = await req.text()

  const { valid, reference, status, paynowReference, amount } =
    parsePaynowCallback(raw, process.env.PAYNOW_INTEGRATION_KEY ?? '')

  // Bad hash — reject silently with 200 so Paynow doesn't keep retrying
  if (!valid) return OK()

  // reference format: zimlearn-{planId}-{userId8}-{timestamp}-{paymentId}
  // The payment UUID itself contains dashes, so take the last five segments.
  const paymentId = extractPaymentId(reference)
  if (!paymentId) return OK()

  const db = createServiceClient()
  const { data: payment } = await db
    .from('payments').select(PAYMENT_COLUMNS).eq('id', paymentId).single() as { data: PaymentRow | null }

  if (!payment || payment.status === 'paid') return OK()

  const normalized = (status ?? '').toLowerCase()

  if (PAYNOW_PAID_STATUSES.includes(normalized)) {
    if (!amountCovers(amount, payment.amount_usd)) {
      console.error(`[paynow/callback] amount mismatch for ${payment.id}: got ${amount}, expected ${payment.amount_usd}`)
      // Leave it pending for a human to review rather than silently failing it
      await notifyAdmin(`Paynow amount mismatch on payment ${payment.id}: received ${amount}, expected ${payment.amount_usd}. Left as pending.`)
      return OK()
    }
    const result = await fulfillPayment(db, payment, { gatewayReference: paynowReference })
    if (!result.ok) console.error('[paynow/callback] fulfil failed:', result.reason)
    return OK()
  }

  if (normalized === 'cancelled' || normalized === 'failed') {
    await db.from('payments')
      .update({ status: normalized, paynow_reference: paynowReference })
      .eq('id', payment.id)
      .neq('status', 'paid')
  }
  // Other statuses (Sent, Awaiting Delivery, …) are intermediate — leave pending.

  // Always respond 200 — Paynow retries on non-200
  return OK()
}


async function notifyAdmin(message: string): Promise<void> {
  const to = process.env.ADMIN_ALERT_EMAIL
  if (!to) return
  try {
    const { sendEmail } = await import('@/lib/email')
    await sendEmail(to, '⚠️ ZimLearn payment needs review', `<p>${message.replace(/</g, '&lt;')}</p>`)
  } catch { /* best effort */ }
}
