export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'crypto'
import { createServiceClient } from '@/lib/supabase/service'
import Anthropic from '@anthropic-ai/sdk'
import { sendSMS } from '@/lib/sms'
import { hasPaidAccess } from '@/lib/ai-quota'
import { KnowledgeEngine } from '@/lib/ai/knowledge-engine'

const client = new Anthropic()

// Core system prompt (simplified for WhatsApp)
const WHATSAPP_PROMPT = `You are MaFundi, the official AI Teacher for ZimLearn.
You are communicating via WhatsApp. Keep your responses concise (under 800 characters) but highly informative.
Use ZIMSEC syllabus alignment. Be encouraging.
If the student asks for a past paper, tell them to log in to zim-elearningai.co.zw for full access.
Always prefer local Zimbabwean examples.`

// Free plan daily limit for WhatsApp
const FREE_WHATSAPP_DAILY_LIMIT = 10

/**
 * GET — webhook verification challenge for Twilio / Meta / Africa's Talking.
 * Providers send a GET with a hub.challenge or just check for a 200.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const challenge = searchParams.get('hub.challenge')
  const verify_token = searchParams.get('hub.verify_token')

  // Meta WhatsApp Business API verification
  const expected = process.env.WHATSAPP_VERIFY_TOKEN
  if (challenge && expected && verify_token === expected) {
    return new NextResponse(challenge, { status: 200 })
  }

  // Generic 200 OK for Twilio / Africa's Talking health checks
  return NextResponse.json({ ok: true, service: 'MaFundi WhatsApp Webhook' })
}

/**
 * Inbound messages must be authenticated, otherwise anyone can POST a fake
 * "From" number and make us send SMS (billed to us) or impersonate a student.
 * - Twilio: X-Twilio-Signature checked with TWILIO_AUTH_TOKEN.
 * - Other providers: configure the webhook URL with ?token=WHATSAPP_WEBHOOK_SECRET.
 * Fails closed when neither is configured.
 */
function isAuthenticWebhook(req: NextRequest, form: FormData): boolean {
  const twilioToken = process.env.TWILIO_AUTH_TOKEN
  const signature = req.headers.get('x-twilio-signature')
  if (twilioToken && signature) {
    const site = (process.env.NEXT_PUBLIC_SITE_URL ?? '').replace(/\/$/, '')
    const url = `${site}${req.nextUrl.pathname}${req.nextUrl.search}`
    const params = Array.from(form.keys()).sort()
      .map((k) => k + (form.get(k)?.toString() ?? '')).join('')
    const digest = createHmac('sha1', twilioToken).update(url + params).digest('base64')
    const a = Buffer.from(digest), b = Buffer.from(signature)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const secret = process.env.WHATSAPP_WEBHOOK_SECRET
  return !!secret && req.nextUrl.searchParams.get('token') === secret
}

/** +263771234567 and 0771234567 refer to the same Zimbabwean number. */
function phoneVariants(phone: string): string[] {
  const digits = phone.replace(/[^\d+]/g, '')
  const variants = new Set([phone, digits])
  if (digits.startsWith('+263')) variants.add('0' + digits.slice(4))
  if (digits.startsWith('263')) { variants.add('+' + digits); variants.add('0' + digits.slice(3)) }
  if (digits.startsWith('0')) variants.add('+263' + digits.slice(1))
  return Array.from(variants)
}

/** Only fetch media from the messaging provider, never an arbitrary URL (SSRF). */
function isTrustedMediaUrl(raw: string | undefined): raw is string {
  if (!raw) return false
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && (u.hostname === 'api.twilio.com' || u.hostname.endsWith('.twilio.com'))
  } catch {
    return false
  }
}

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData()
    if (!isAuthenticWebhook(req, formData)) {
      return NextResponse.json({ ok: false }, { status: 401 })
    }
    // Support both Twilio (From/Body/Media) and Africa's Talking
    // Twilio sends "whatsapp:+2637…"; profiles store the bare number
    const rawFrom = formData.get('From')?.toString() || formData.get('from')?.toString()
    const from = rawFrom?.replace(/^whatsapp:/i, '').trim()
    const text = formData.get('Body')?.toString() || formData.get('text')?.toString() || ''
    const numMedia = parseInt(formData.get('NumMedia')?.toString() || '0')
    const mediaUrl = formData.get('MediaUrl0')?.toString()
    const mediaType = formData.get('MediaContentType0')?.toString() || 'image/jpeg'

    if (!from || (!text && numMedia === 0)) {
      return NextResponse.json({ ok: false }, { status: 400 })
    }

    // No user session on a webhook — the service client is required to see profiles.
    const supabase = createServiceClient()

    // 1. Identify student by phone number
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, full_name, role, plan, trial_ends_at')
      .in('phone', phoneVariants(from))
      .limit(1)
      .maybeSingle()

    if (!profile || profile.role !== 'student') {
      // If not registered, send a welcome/invite message
      await sendSMS(from, "Mhoro! I'm MaFundi, your AI Teacher. I don't recognize this number. Please register at https://zim-elearningai.co.zw to start learning!")
      return NextResponse.json({ ok: true })
    }

    // 2. Fetch or Create Unified Conversation Thread
    const { data: recentConv } = await supabase
      .from('ai_teacher_conversations')
      .select('id')
      .eq('student_id', profile.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    let convId = recentConv?.id
    if (!convId) {
      const { data: newConv } = await supabase
        .from('ai_teacher_conversations')
        .insert({ student_id: profile.id, title: text.slice(0, 40) })
        .select('id')
        .single()
      convId = newConv?.id
    }

    if (!convId) return NextResponse.json({ ok: false }, { status: 500 })

    // Insert the WhatsApp text into the web database thread
    await supabase.from('ai_teacher_messages').insert({
      conversation_id: convId,
      role: 'user',
      content: numMedia > 0 ? `[Image Sent via WhatsApp]\n${text}` : text,
      metadata: { source: 'whatsapp', student_phone: from, media_url: mediaUrl }
    })

    // Update conversation timestamp
    await supabase.from('ai_teacher_conversations').update({ updated_at: new Date().toISOString() }).eq('id', convId)

    // Fetch unified conversation history (last 5 messages)
    const { data: history } = await supabase
      .from('ai_teacher_messages')
      .select('role, content')
      .eq('conversation_id', convId)
      .order('created_at', { ascending: false })
      .limit(8)

    // Newest 8, back in chronological order for the model
    const mappedMessages: any[] = (history || []).reverse().map(h => ({ role: h.role as 'user' | 'assistant', content: h.content }))

    if (numMedia > 0 && isTrustedMediaUrl(mediaUrl) && mappedMessages.length > 0) {
      try {
        const imgRes = await fetch(mediaUrl)
        const arrayBuffer = await imgRes.arrayBuffer()
        const base64Data = Buffer.from(arrayBuffer).toString('base64')
        
        // Replace the plain text DB record locally for the AI inference with the rich image payload
        mappedMessages[mappedMessages.length - 1].content = [
          { type: 'image', source: { type: 'base64', media_type: mediaType === 'image/png' ? 'image/png' : 'image/jpeg', data: base64Data } },
          { type: 'text', text: text || "Please analyze this image. Solve any problems shown or explain the concepts step-by-step." }
        ]
      } catch (e) {
        console.error('Failed to process WhatsApp media', e)
      }
    }

    // Quota check for students without paid access (no paid plan, no active trial)
    if (!hasPaidAccess(profile)) {
      const { data: quota } = await supabase
        .from('profiles')
        .select('ai_requests_today, ai_quota_reset_at')
        .eq('id', profile.id)
        .single()

      const resetAt = quota?.ai_quota_reset_at ? new Date(quota.ai_quota_reset_at) : new Date(0)
      const now = new Date()
      const needsReset = now.getUTCDate() !== resetAt.getUTCDate() || now.getUTCMonth() !== resetAt.getUTCMonth()

      if (needsReset) {
        await supabase.from('profiles').update({ ai_requests_today: 0, ai_quota_reset_at: now.toISOString() }).eq('id', profile.id)
      } else if ((quota?.ai_requests_today ?? 0) >= FREE_WHATSAPP_DAILY_LIMIT) {
        await sendSMS(from, `You've reached your free daily limit of ${FREE_WHATSAPP_DAILY_LIMIT} WhatsApp questions. Upgrade at zim-elearningai.co.zw for unlimited access!`)
        return NextResponse.json({ ok: true })
      }

      await supabase.from('profiles').update({ ai_requests_today: (quota?.ai_requests_today ?? 0) + 1 }).eq('id', profile.id)
    }

    // 3. Retrieve ZIMSEC Knowledge Context (RAG)
    let ragContext = ''
    try {
      const semanticChunks = await KnowledgeEngine.search(text, { 
        limit: 3, 
        threshold: 0.25 
      })
      if (semanticChunks && semanticChunks.length > 0) {
        ragContext = "\n\n--- ZIMSEC KNOWLEDGE BASE CONTEXT ---\n" + 
          semanticChunks.map(c => `[From ${c.metadata?.title || 'Notes'}]:\n${c.content}`).join('\n\n')
      }
    } catch (vErr) {
      console.error('[WhatsApp RAG Error]', vErr)
    }

    // 4. Generate AI Response using mapped history (Vision supported)
    const response = await client.messages.create({
      model: numMedia > 0 ? 'claude-sonnet-4-5' : 'claude-haiku-4-5',
      max_tokens: 500,
      system: WHATSAPP_PROMPT + ragContext,
      messages: mappedMessages,
    })

    const aiMsg = response.content[0].type === 'text' ? response.content[0].text : "I'm sorry, I couldn't process that. Please try again."

    // 5. Send back via WhatsApp (Twilio/Africa's Talking)
    await sendSMS(from, aiMsg)

    // 6. Log the assistant response to the shared web thread
    await supabase.from('ai_teacher_messages').insert({
      conversation_id: convId,
      role: 'assistant',
      content: aiMsg,
      metadata: { source: 'whatsapp', student_phone: from }
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[WhatsApp Webhook Error]', err)
    return NextResponse.json({ ok: false }, { status: 500 })
  }
}
