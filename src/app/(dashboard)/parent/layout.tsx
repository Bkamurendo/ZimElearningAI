import { requireRole } from '@/lib/auth/guards'
import ParentSidebar from './ParentSidebar'

export default async function ParentLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const { supabase, user } = await requireRole(['parent', 'admin'])

  let userName = 'Parent'
  if (user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('full_name')
      .eq('id', user.id)
      .single()
    userName = profile?.full_name ?? 'Parent'
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <ParentSidebar userName={userName} />
      <div className="lg:pl-64">
        <div className="pt-14 lg:pt-0">{children}</div>
      </div>
    </div>
  )
}
