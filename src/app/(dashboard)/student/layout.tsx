import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { enforceMfa } from '@/lib/auth/mfa'
import StudentSidebar from './StudentSidebar'
import { MobileBottomNav } from '@/components/MobileBottomNav'
import TrialStatusBanner from '@/components/TrialStatusBanner'

export default async function StudentLayout({ children }: { children: React.ReactNode }) {
  const supabase = createClient()
  
  // Safely check for user without crashing on null data
  const { data, error: _authError } = await supabase.auth.getUser()
  const user = data?.user
  if (!user) redirect('/login')
  await enforceMfa(supabase, user.id)

  let userName = 'Student'
  let streak = 0
  let unreadNotifications = 0
  let unreadMessages = 0
  let plan: 'free' | 'starter' | 'pro' | 'elite' | 'ultimate' = 'free'
  let aiUsed = 0
  let trialEndsAt: string | null = null
  let subscriptionExpiresAt: string | null = null
  let hasChallenge = false
  let activeMissionsCount = 0

  if (user) {
    try {
      // Step 1: guaranteed columns (always exist)
      const { data: profile, error: pError } = await supabase
        .from('profiles')
        .select('full_name, schools(subscription_plan, subscription_expires_at)')
        .eq('id', user.id)
        .single()

      if (pError || !profile) {
        console.warn('[StudentLayout] Profile not found:', pError?.message)
      } else {
        userName = profile.full_name ?? 'Student'
      }

      // Step 2: optional monetisation columns (added by PRODUCTION_RUN_THIS.sql)
      try {
        const { data: planData } = await supabase
          .from('profiles')
          .select('plan, ai_requests_today, ai_quota_reset_at, trial_ends_at, pro_expires_at')
          .eq('id', user.id)
          .single()

        if (planData) {
          let effectivePlan = (planData.plan ?? 'free') as typeof plan
          const rawSchool = (profile as any)?.schools
          const schoolSub = Array.isArray(rawSchool) ? rawSchool[0] : rawSchool
          if (effectivePlan === 'free' && schoolSub?.subscription_plan === 'pro') {
            const expiresAt = schoolSub.subscription_expires_at
            if (!expiresAt || new Date(expiresAt) > new Date()) effectivePlan = 'pro' as typeof plan
          }
          plan = effectivePlan
          trialEndsAt = planData.trial_ends_at ?? null
          subscriptionExpiresAt = planData.pro_expires_at ?? null
          const now = new Date()
          const resetAt = new Date(planData.ai_quota_reset_at ?? now)
          const isNewDay = now.getTime() - resetAt.getTime() >= 24 * 60 * 60 * 1000
          aiUsed = isNewDay ? 0 : (planData.ai_requests_today ?? 0)
        }
      } catch { /* columns may not exist yet — use free defaults */ }
    } catch (e) {
      console.error('[StudentLayout] Critical error fetching profile:', e)
    }

    const { data: sp } = await supabase
      .from('student_profiles').select('id').eq('user_id', user.id).single() as { data: { id: string } | null; error: unknown }

    if (sp) {
      const { data: s } = await supabase
        .from('student_streaks').select('current_streak').eq('student_id', sp.id).single() as { data: { current_streak: number } | null; error: unknown }
      streak = s?.current_streak ?? 0
    }

    // Unread notifications
    try {
      const { count } = await supabase
        .from('notifications').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('read', false)
      unreadNotifications = count ?? 0
    } catch { /* table may not exist */ }

    // Unread messages
    try {
      const { count } = await supabase
        .from('messages').select('id', { count: 'exact', head: true })
        .eq('recipient_id', user.id).eq('read', false)
      unreadMessages = count ?? 0
    } catch { /* table may not exist */ }

    // Active recovery missions count
    try {
      if (sp) {
        const { count } = await supabase
          .from('student_remediation_missions')
          .select('id', { count: 'exact', head: true })
          .eq('student_id', sp.id)
          .eq('status', 'active')
        activeMissionsCount = count ?? 0
      }
    } catch { /* table may not exist yet */ }

    // Check if today's challenge is available and not yet attempted
    try {
      if (sp) {
        const { data: spFull } = await supabase
          .from('student_profiles')
          .select('zimsec_level')
          .eq('user_id', user.id)
          .single() as { data: { zimsec_level: string } | null; error: unknown }

        if (spFull?.zimsec_level) {
          const todayStr = new Date().toISOString().split('T')[0]
          const { data: todayChallenge } = await supabase
            .from('daily_challenges')
            .select('id')
            .eq('challenge_date', todayStr)
            .eq('zimsec_level', spFull.zimsec_level)
            .single()

          if (todayChallenge) {
            const { data: attempt } = await supabase
              .from('daily_challenge_attempts')
              .select('id')
              .eq('challenge_id', todayChallenge.id)
              .eq('user_id', user.id)
              .single()
            hasChallenge = !attempt
          } else {
            // Challenge not yet generated — mark as available so user can trigger generation
            hasChallenge = true
          }
        }
      }
    } catch { /* daily_challenges table may not exist yet */ }
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <StudentSidebar
        userName={userName}
        streak={streak}
        unreadNotifications={unreadNotifications}
        unreadMessages={unreadMessages}
        plan={plan}
        aiUsed={aiUsed}
        trialEndsAt={trialEndsAt}
        subscriptionExpiresAt={subscriptionExpiresAt}
        hasChallenge={hasChallenge}
        activeMissionsCount={activeMissionsCount}
      />
      <div className="lg:pl-64 pb-20 lg:pb-0">
        <div className="pt-14 lg:pt-0">
          <TrialStatusBanner trialEndsAt={trialEndsAt} subscriptionExpiresAt={subscriptionExpiresAt} plan={plan} />
          {children}
        </div>
      </div>
      <MobileBottomNav role="student" />
    </div>
  )
}
