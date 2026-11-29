import { NextRequest, NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { enforceMfa } from '@/lib/auth/mfa'

/** True when the request carries `Authorization: Bearer <CRON_SECRET>`. Fails closed if the secret is unset. */
export function hasCronSecret(req: NextRequest | Request): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  return req.headers.get('authorization') === `Bearer ${secret}`
}

/**
 * Guard for cron/internal endpoints. Returns a 401/500 response to send back,
 * or null when the request is authorised.
 */
export function requireCronSecret(req: NextRequest | Request): NextResponse | null {
  if (!process.env.CRON_SECRET) {
    console.error('[cron] CRON_SECRET env var not set')
    return NextResponse.json({ error: 'Server misconfiguration' }, { status: 500 })
  }
  if (!hasCronSecret(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return null
}

/** True when the signed-in user (cookie session) has the admin role. */
export async function isAdminRequest(): Promise<boolean> {
  try {
    const supabase = createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return false
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
    return profile?.role?.toLowerCase() === 'admin'
  } catch {
    return false
  }
}

/** Allow either a cron/internal caller (CRON_SECRET) or a signed-in admin. */
export async function requireCronOrAdmin(req: NextRequest | Request): Promise<NextResponse | null> {
  if (hasCronSecret(req)) return null
  if (await isAdminRequest()) return null
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}

const ROLE_HOME: Record<string, string> = {
  student: '/student/dashboard',
  teacher: '/teacher/dashboard',
  parent: '/parent/dashboard',
  admin: '/admin/dashboard',
  school_admin: '/school-admin/dashboard',
  sponsor: '/sponsor/dashboard',
}

/**
 * Server-component guard for dashboard layouts. Redirects to /login when
 * signed out, or to the user's own dashboard when their role isn't allowed.
 */
export async function requireRole(allowed: string[]) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('role, full_name').eq('id', user.id).single()
  const role = profile?.role?.toLowerCase() ?? ''

  if (!allowed.includes(role)) {
    redirect(ROLE_HOME[role] ?? '/onboarding')
  }
  await enforceMfa(supabase, user.id)
  return { supabase, user, profile, role }
}
