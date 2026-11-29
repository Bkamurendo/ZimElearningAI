export const dynamic = 'force-dynamic';
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { hasPaidAccess } from '@/lib/ai-quota'
import PastPaperClient from './PastPaperClient'

export default async function PastPaperPage({
  params,
}: {
  params: { subjectCode: string }
}) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: subject } = await supabase
    .from('subjects')
    .select('id, name, code, zimsec_level')
    .eq('code', params.subjectCode)
    .single() as { data: { id: string; name: string; code: string; zimsec_level: string } | null; error: unknown }

  if (!subject) redirect('/student/dashboard')
  const subjectData = subject as { id: string; name: string; code: string; zimsec_level: string }

  const { data: planProfile } = await supabase.from('profiles').select('plan, trial_ends_at').eq('id', user.id).single()
  const isPaid = hasPaidAccess(planProfile)

  const { data: studentProfile } = await supabase
    .from('student_profiles')
    .select('id')
    .eq('user_id', user.id)
    .single() as { data: { id: string } | null; error: unknown }

  // Get recent past paper attempts for this subject
  const { data: recentAttempts } = await supabase
    .from('quiz_attempts')
    .select('score, total, topic, created_at')
    .eq('student_id', studentProfile?.id ?? '')
    .eq('subject_id', subject.id)
    .ilike('topic', 'Past Paper%')
    .order('created_at', { ascending: false })
    .limit(5) as { data: { score: number; total: number; topic: string; created_at: string }[] | null; error: unknown }

  return (
    <PastPaperClient
      subject={subjectData}
      recentAttempts={recentAttempts ?? []}
      isPaid={isPaid}
    />
  )
}
