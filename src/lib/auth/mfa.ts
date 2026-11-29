import { createHmac, timingSafeEqual } from 'crypto'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

/**
 * Second-factor enforcement for dashboard pages.
 *
 * Login only *redirected* MFA users to /mfa-verify; nothing stopped them from
 * opening /student/dashboard directly after the password step. Dashboard
 * layouts now call enforceMfa():
 *   - Supabase TOTP: the session must be at AAL2 when the user has a factor.
 *   - Custom email/SMS codes: a signed, HttpOnly cookie set by
 *     /api/auth/mfa/verify-custom must be present for this user.
 */

export const MFA_COOKIE = 'zl_mfa'
const MFA_TTL_SECONDS = 12 * 60 * 60

function secret(): string {
  const s = process.env.MFA_COOKIE_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!s) throw new Error('MFA_COOKIE_SECRET (or SUPABASE_SERVICE_ROLE_KEY) must be set')
  return s
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url')
}

/** Value for the cookie set after a successful custom-OTP check. */
export function createMfaCookieValue(userId: string): string {
  const exp = Math.floor(Date.now() / 1000) + MFA_TTL_SECONDS
  const payload = `${userId}.${exp}`
  return `${payload}.${sign(payload)}`
}

export const mfaCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: MFA_TTL_SECONDS,
}

export function isValidMfaCookie(value: string | undefined, userId: string): boolean {
  if (!value) return false
  const parts = value.split('.')
  if (parts.length !== 3) return false
  const [uid, exp, sig] = parts
  if (uid !== userId || Number(exp) * 1000 < Date.now()) return false
  const expected = Buffer.from(sign(`${uid}.${exp}`))
  const given = Buffer.from(sig)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function enforceMfa(supabase: any, userId: string): Promise<void> {
  // 1. Supabase TOTP factors
  try {
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    if (aal && aal.nextLevel === 'aal2' && aal.currentLevel !== 'aal2') {
      redirect('/mfa-verify')
    }
  } catch (err) {
    if (isRedirect(err)) throw err
  }

  // 2. Custom email / phone codes (column may not exist on older databases)
  let method: string | null = null
  try {
    const { data } = await supabase.from('profiles').select('mfa_method').eq('id', userId).single()
    method = data?.mfa_method ?? null
  } catch {
    method = null
  }
  if (method === 'email' || method === 'phone') {
    if (!isValidMfaCookie(cookies().get(MFA_COOKIE)?.value, userId)) {
      redirect(`/mfa-verify?method=${method}`)
    }
  }
}

function isRedirect(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'digest' in err &&
    String((err as { digest?: string }).digest).startsWith('NEXT_REDIRECT')
}
