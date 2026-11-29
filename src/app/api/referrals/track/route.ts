export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

/**
 * POST /api/referrals/track
 * Called after a new user signs up via a referral link.
 * Body: { referralCode: string }
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const supabase = createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { referralCode } = await req.json() as { referralCode?: string }
    if (!referralCode) return NextResponse.json({ error: 'No referral code' }, { status: 400 })

    // Find the referrer
    const { data: referrer } = await supabase
      .from('profiles')
      .select('id')
      .eq('referral_code', referralCode.toUpperCase())
      .single()

    if (!referrer || referrer.id === user.id) {
      return NextResponse.json({ error: 'Invalid referral code' }, { status: 400 })
    }

    // Check user wasn't already referred
    const { data: existing } = await supabase
      .from('referrals')
      .select('id')
      .eq('referred_id', user.id)
      .single()

    if (existing) return NextResponse.json({ ok: true, message: 'Already tracked' })

    // Record the referral
    await supabase.from('referrals').insert({
      referrer_id: referrer.id,
      referred_id: user.id,
    })

    // Link referred_by on their profile
    await supabase.from('profiles').update({ referred_by: referrer.id }).eq('id', user.id)

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[referrals/track]', err)
    return NextResponse.json({ error: 'Server error' }, { status: 500 })
  }
}

// Referral conversion rewards are granted in src/lib/payments/fulfill.ts when a
// referred user's first payment is confirmed (no public endpoint needed).

