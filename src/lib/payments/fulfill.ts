/**
 * Single source of truth for "a payment succeeded — grant what was bought".
 *
 * Used by the Paynow webhook, the Paynow poll endpoint and the Flutterwave
 * verify redirect. Always call it with the service-role client: the Paynow
 * webhook has no user session, and billing columns on `profiles` are only
 * writable by the service role (see supabase/026_billing_hardening.sql).
 */
import { PLANS, type PlanId } from '@/lib/paynow'
import { createServiceClient } from '@/lib/supabase/service'

type Db = ReturnType<typeof createServiceClient>

export interface PaymentRow {
  id: string
  user_id: string
  plan_id: string | null
  status: string | null
  item_type: string | null
  item_id: string | null
  amount_usd: number | null
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Payment references end with the payments-table UUID, e.g.
 * zimlearn-pro_monthly-1a2b3c4d-1717000000000-<uuid>. The UUID itself contains
 * dashes, so it must be matched whole (splitting on '-' only yields its tail).
 */
export function extractPaymentId(reference: string | null | undefined): string | null {
  const match = (reference ?? '').match(UUID_RE)
  return match ? match[0].toLowerCase() : null
}

export const PAYMENT_COLUMNS = 'id, user_id, plan_id, status, item_type, item_id, amount_usd'

/** A gateway-reported amount must cover what we charged (1 cent tolerance). */
export function amountCovers(paid: number | null | undefined, expected: number | null | undefined): boolean {
  if (expected == null) return true
  if (paid == null || Number.isNaN(Number(paid))) return false
  return Number(paid) + 0.01 >= Number(expected)
}

export type FulfillResult =
  | { ok: true; alreadyPaid: boolean; tier: string | null }
  | { ok: false; reason: string }

/**
 * Marks the payment paid exactly once and grants the purchase. Safe to call
 * repeatedly (webhook + poll race): only the call that flips status to 'paid'
 * grants anything.
 */
export async function fulfillPayment(
  db: Db,
  payment: PaymentRow,
  opts: { gatewayReference?: string | null } = {},
): Promise<FulfillResult> {
  if (payment.status === 'paid') {
    return { ok: true, alreadyPaid: true, tier: PLANS[payment.plan_id as PlanId]?.tier ?? null }
  }

  // Atomic claim: only one caller can move this row to 'paid'.
  const { data: claimed, error: claimErr } = await db
    .from('payments')
    .update({
      status: 'paid',
      paid_at: new Date().toISOString(),
      ...(opts.gatewayReference ? { paynow_reference: opts.gatewayReference } : {}),
    })
    .eq('id', payment.id)
    .neq('status', 'paid')
    .select('id')

  if (claimErr) return { ok: false, reason: claimErr.message }
  if (!claimed || claimed.length === 0) {
    return { ok: true, alreadyPaid: true, tier: PLANS[payment.plan_id as PlanId]?.tier ?? null }
  }

  const plan = PLANS[payment.plan_id as PlanId]
  const itemType = payment.item_type ?? 'subscription'
  const now = new Date()

  if (itemType === 'ai_grade_report' || itemType === 'subject_pack') {
    await db.from('one_time_purchases').insert({
      user_id: payment.user_id,
      item_type: itemType,
      item_id: payment.item_id,
      amount_usd: payment.amount_usd,
      status: 'completed',
      payment_id: payment.id,
    })
    if (itemType === 'subject_pack' && payment.item_id) {
      await db.from('subject_access').upsert({
        user_id: payment.user_id,
        subject_id: payment.item_id,
        expires_at: new Date(now.getFullYear(), 11, 31).toISOString(),
      })
    }
    await grantReferralReward(db, payment.user_id)
    return { ok: true, alreadyPaid: false, tier: null }
  }

  if (itemType === 'monitoring') {
    const { data: prof } = await db.from('profiles').select('monitoring_expires_at').eq('id', payment.user_id).single()
    const base = laterOf(now, prof?.monitoring_expires_at)
    base.setDate(base.getDate() + (plan?.days ?? 30))
    await db.from('profiles').update({ monitoring_expires_at: base.toISOString() }).eq('id', payment.user_id)
    await grantReferralReward(db, payment.user_id)
    return { ok: true, alreadyPaid: false, tier: 'monitoring' }
  }

  // Subscription: renewals extend from the current expiry instead of resetting it.
  const tier = plan?.tier ?? 'pro'
  const { data: prof } = await db.from('profiles').select('pro_expires_at').eq('id', payment.user_id).single()
  const expiresAt = laterOf(now, prof?.pro_expires_at)
  expiresAt.setDate(expiresAt.getDate() + (plan?.days ?? 30))

  await db.from('profiles')
    .update({ plan: tier, pro_expires_at: expiresAt.toISOString() })
    .eq('id', payment.user_id)

  await grantReferralReward(db, payment.user_id)
  return { ok: true, alreadyPaid: false, tier }
}

function laterOf(now: Date, iso: string | null | undefined): Date {
  const other = iso ? new Date(iso) : null
  return other && !Number.isNaN(other.getTime()) && other > now ? new Date(other) : new Date(now)
}

/** First paid purchase by a referred user credits the referrer once. Never throws. */
async function grantReferralReward(db: Db, userId: string): Promise<void> {
  try {
    const nowIso = new Date().toISOString()
    // Claim the referral atomically so concurrent fulfilments can't double-credit.
    const { data: claimed } = await db
      .from('referrals')
      .update({ converted_at: nowIso, reward_granted: true, reward_granted_at: nowIso })
      .eq('referred_id', userId)
      .eq('reward_granted', false)
      .select('referrer_id')
    const referrerId = claimed?.[0]?.referrer_id
    if (!referrerId) return

    const { data: referrer } = await db
      .from('profiles').select('referral_credits, email, full_name').eq('id', referrerId).single()
    if (!referrer) return

    await db.from('profiles')
      .update({ referral_credits: (referrer.referral_credits ?? 0) + 1 })
      .eq('id', referrerId)

    if (referrer.email) {
      const { sendEmail } = await import('@/lib/email')
      const name = referrer.full_name?.split(' ')[0] ?? 'there'
      await sendEmail(
        referrer.email,
        '🎉 You earned a free month on ZimLearn!',
        `<div style="font-family:sans-serif;max-width:500px;margin:0 auto"><div style="background:linear-gradient(135deg,#16a34a,#15803d);padding:32px;text-align:center;border-radius:12px 12px 0 0"><h1 style="color:#fff;margin:0">You earned a free month! 🎉</h1></div><div style="padding:32px;background:#fff"><p style="font-size:16px;color:#374151">Hi ${name}, someone you referred just upgraded! <strong>1 free month</strong> has been credited to your account.</p><div style="text-align:center;margin:24px 0"><a href="https://zim-elearningai.co.zw/student/referral" style="background:#16a34a;color:#fff;padding:12px 28px;text-decoration:none;border-radius:8px;font-weight:700;display:inline-block">View My Referrals</a></div></div></div>`,
      ).catch(() => {})
    }
  } catch {
    // Referral rewards must never break payment processing
  }
}
