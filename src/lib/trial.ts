import { createServiceClient } from '@/lib/supabase/service'

export const TRIAL_DAYS = 7

/**
 * Starts the free trial for a student who has never had one. Idempotent:
 * does nothing if trial_ends_at is already set or the user is on a paid plan.
 * Uses the service client because billing columns are not user-writable.
 */
export async function ensureStudentTrial(userId: string): Promise<void> {
  try {
    const db = createServiceClient()
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString()
    await db.from('profiles')
      .update({ trial_ends_at: trialEndsAt })
      .eq('id', userId)
      .is('trial_ends_at', null)
      .or('plan.is.null,plan.eq.free')
  } catch (err) {
    // Never block sign-up/onboarding on the trial write
    console.error('[trial] could not start trial for', userId, err)
  }
}
