export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { checkRateLimit } from '@/lib/rate-limit'
import { sendEmail } from '@/lib/email'
import { escapeHtml } from '@/lib/escape-html'

const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '')

/**
 * POST /api/schools/inquiry — public "talk to sales" form for schools.
 * School licences are the highest-value sale, so a lead must never be lost:
 * it is stored with the service client (anonymous visitors can't insert under
 * RLS) and emailed to the admin as a backup.
 */
export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
    if (!checkRateLimit(`school-inquiry:${ip}`, { limit: 5, windowSecs: 3600 }).success) {
      return NextResponse.json({ error: 'Too many submissions — please try again later.' }, { status: 429 })
    }

    const body = await req.json()
    const name = clip(body.name, 100)
    const role = clip(body.role, 100)
    const school = clip(body.school, 200)
    const phone = clip(body.phone, 30)
    const email = clip(body.email, 200)
    const students = clip(String(body.students ?? ''), 20)
    const message = clip(body.message, 2000)

    if (!name || !role || !school || !phone) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
    }

    let saved = false
    try {
      const { error } = await createServiceClient().from('school_inquiries').insert({
        contact_name: name,
        contact_role: role,
        school_name: school,
        phone,
        email: email || null,
        student_count: students || null,
        message: message || null,
      })
      if (error) console.error('[school-inquiry] insert failed:', error.message)
      else saved = true
    } catch (err) {
      console.error('[school-inquiry] insert threw:', err)
    }

    const adminEmail = process.env.ADMIN_ALERT_EMAIL
    let emailed = false
    if (adminEmail) {
      try {
        const result = await sendEmail(
          adminEmail,
          `🏫 New school inquiry: ${school}`,
          `<div style="font-family:sans-serif;max-width:560px">
            <h2>New school inquiry</h2>
            <p><strong>${escapeHtml(name)}</strong> (${escapeHtml(role)}) at <strong>${escapeHtml(school)}</strong></p>
            <p>Phone: ${escapeHtml(phone)}<br>Email: ${escapeHtml(email || '—')}<br>Students: ${escapeHtml(students || '—')}</p>
            <p style="white-space:pre-wrap">${escapeHtml(message || '')}</p>
          </div>`,
        )
        emailed = result.success
      } catch (err) {
        console.error('[school-inquiry] admin email failed:', err)
      }
    }

    if (!saved && !emailed) {
      return NextResponse.json({ error: 'We could not submit your inquiry. Please call or WhatsApp us instead.' }, { status: 500 })
    }
    return NextResponse.json({ success: true })
  } catch {
    return NextResponse.json({ error: 'Failed to submit inquiry' }, { status: 500 })
  }
}
