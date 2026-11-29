// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseClient = any

export const FREE_DAILY_LIMIT = 5

export async function getUserPlan(supabase: SupabaseClient, userId: string): Promise<string> {
  const { data } = await supabase.from('profiles').select('plan').eq('id', userId).single()
  return data?.plan ?? 'free'
}

export const PAID_PLANS = ['starter', 'pro', 'elite', 'ultimate'] as const
export type Tier = 'free' | (typeof PAID_PLANS)[number]

const TIER_RANK: Record<Tier, number> = { free: 0, starter: 1, pro: 2, elite: 3, ultimate: 4 }

/** The tier granted during the free trial (onboarding promises full Pro access). */
export const TRIAL_TIER: Tier = 'pro'

export function isPaidPlan(plan: string | null | undefined): boolean {
  return (PAID_PLANS as readonly string[]).includes(plan ?? '')
}

export function isTrialActive(trialEndsAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!trialEndsAt) return false
  const end = new Date(trialEndsAt)
  return !isNaN(end.getTime()) && end.getTime() > now.getTime()
}

/**
 * The tier a user actually gets right now: their paid plan, or Pro while an
 * unpaid student is still inside their free trial, otherwise 'free'.
 */
export function effectiveTier(profile: { plan?: string | null; trial_ends_at?: string | null } | null | undefined): Tier {
  const plan = (profile?.plan ?? 'free') as Tier
  const paidTier: Tier = isPaidPlan(plan) ? plan : 'free'
  if (isTrialActive(profile?.trial_ends_at) && TIER_RANK[paidTier] < TIER_RANK[TRIAL_TIER]) return TRIAL_TIER
  return paidTier
}

/** True when the user has any paid-level access (paid plan or active trial). */
export function hasPaidAccess(profile: { plan?: string | null; trial_ends_at?: string | null } | null | undefined): boolean {
  return effectiveTier(profile) !== 'free'
}

/** True when the user's effective tier is at least `min` (e.g. 'pro'). */
export function hasTierAtLeast(
  profile: { plan?: string | null; trial_ends_at?: string | null } | null | undefined,
  min: Tier,
): boolean {
  return TIER_RANK[effectiveTier(profile)] >= TIER_RANK[min]
}

export interface QuotaResult {
  allowed: boolean
  used: number
  limit: number
  remaining: number
  resetsAt: string
}

export async function checkAIQuota(
  supabase: SupabaseClient,
  userId: string
): Promise<QuotaResult> {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('plan, trial_ends_at, ai_requests_today, ai_quota_reset_at')
    .eq('id', userId)
    .single()

  if (error || !profile) {
    // Fail open — quota columns may not exist yet
    return { allowed: true, used: 0, limit: FREE_DAILY_LIMIT, remaining: FREE_DAILY_LIMIT, resetsAt: tomorrowMidnightUTC() }
  }

  // Paid users and students inside their free trial have unlimited AI access
  if (hasPaidAccess(profile)) {
    return { allowed: true, used: 0, limit: 9999, remaining: 9999, resetsAt: tomorrowMidnightUTC() }
  }

  // Free users: enforce daily limit
  const now = new Date()
  const resetAt = new Date(profile.ai_quota_reset_at ?? now)
  const isNewDay = now.getTime() - resetAt.getTime() >= 24 * 60 * 60 * 1000
  const used: number = isNewDay ? 0 : (profile.ai_requests_today ?? 0)

  if (used >= FREE_DAILY_LIMIT) {
    return { allowed: false, used, limit: FREE_DAILY_LIMIT, remaining: 0, resetsAt: tomorrowMidnightUTC() }
  }

  // Increment counter with the service client: the quota columns are not
  // user-writable (otherwise anyone could reset their own allowance).
  const { createServiceClient } = await import('@/lib/supabase/service')
  await createServiceClient().from('profiles').update({
    ai_requests_today: used + 1,
    ...(isNewDay && { ai_quota_reset_at: now.toISOString() }),
  }).eq('id', userId)

  return {
    allowed: true,
    used: used + 1,
    limit: FREE_DAILY_LIMIT,
    remaining: FREE_DAILY_LIMIT - (used + 1),
    resetsAt: tomorrowMidnightUTC(),
  }
}

function tomorrowMidnightUTC(): string {
  const d = new Date()
  d.setUTCHours(24, 0, 0, 0)
  return d.toISOString()
}

/**
 * Route helper: enforce the daily AI allowance. Returns a 429 response to send
 * back, or null when the request may proceed (and has been counted).
 */
export async function enforceAIQuota(supabase: SupabaseClient, userId: string) {
  const quota = await checkAIQuota(supabase, userId)
  if (quota.allowed) return null
  const { NextResponse } = await import('next/server')
  return NextResponse.json({
    error: `Daily AI limit reached (${quota.limit} requests/day on the free plan). Upgrade for unlimited access.`,
    quota,
    upgrade_url: '/student/upgrade',
  }, { status: 429 })
}

/** Route helper: per-user hourly cap for AI endpoints that don't use the daily allowance. */
export async function enforceAIRateLimit(userId: string, bucket: string, limitPerHour = 30) {
  const { checkRateLimit } = await import('@/lib/rate-limit')
  const rl = checkRateLimit(`ai:${bucket}:${userId}`, { limit: limitPerHour, windowSecs: 3600 })
  if (rl.success) return null
  const { NextResponse } = await import('next/server')
  return NextResponse.json({ error: `Too many requests. Try again in ${rl.retryAfterSecs}s.` }, { status: 429 })
}
