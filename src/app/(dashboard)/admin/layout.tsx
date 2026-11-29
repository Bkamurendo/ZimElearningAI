import { requireRole } from '@/lib/auth/guards'

export const dynamic = 'force-dynamic'

/** Every /admin page requires a signed-in user with the admin role. */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  await requireRole(['admin'])
  return <>{children}</>
}
