-- ============================================================
-- Migration 026: Billing hardening
-- Run in the Supabase SQL Editor. Safe to re-run.
-- ============================================================
--
-- 1. The "profiles_update" policy lets a signed-in user UPDATE their own row,
--    and only `role` was protected (migration 009). Any user could therefore
--    call the API with the public anon key and set plan = 'ultimate',
--    pro_expires_at = 2099-01-01, or reset their AI allowance. This trigger blocks changes to billing
--    columns unless the change comes from the service role (server code) or
--    an admin.
--
-- 2. "payments_service_update" was FOR UPDATE USING (true) with no role, so
--    every signed-in user could rewrite any payment row. The service role
--    bypasses RLS anyway, so the policy is simply dropped.

-- Make sure every column the trigger reads exists (no-ops if they already do),
-- otherwise the trigger would error on every profile update.
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS pro_expires_at        timestamptz;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS trial_ends_at         timestamptz;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS monitoring_expires_at timestamptz;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS referral_credits      integer DEFAULT 0;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS ai_requests_today     integer DEFAULT 0;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS ai_quota_reset_at     timestamptz;

CREATE OR REPLACE FUNCTION public.prevent_billing_self_edit()
RETURNS TRIGGER AS $$
DECLARE
  -- Same logic as Supabase's auth.role(); nullif guards against '' on pooled connections
  jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  );
BEGIN
  -- Server-side code (service role) and direct SQL (no JWT) are trusted.
  IF jwt_role IS NULL OR jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Admins may adjust plans from the admin panel.
  IF public.get_my_role() = 'admin' THEN
    RETURN NEW;
  END IF;

  IF NEW.plan                  IS DISTINCT FROM OLD.plan
  OR NEW.pro_expires_at        IS DISTINCT FROM OLD.pro_expires_at
  OR NEW.trial_ends_at         IS DISTINCT FROM OLD.trial_ends_at
  OR NEW.monitoring_expires_at IS DISTINCT FROM OLD.monitoring_expires_at
  OR NEW.referral_credits      IS DISTINCT FROM OLD.referral_credits
  OR NEW.ai_requests_today     IS DISTINCT FROM OLD.ai_requests_today
  OR NEW.ai_quota_reset_at     IS DISTINCT FROM OLD.ai_quota_reset_at
  THEN
    RAISE EXCEPTION 'Forbidden: billing fields can only be changed by the server (code: BILLING_SELF_EDIT)';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS prevent_billing_self_edit ON public.profiles;
CREATE TRIGGER prevent_billing_self_edit
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.prevent_billing_self_edit();

DROP POLICY IF EXISTS "payments_service_update" ON public.payments;

-- 3. Count wrong MFA code guesses so the limit holds across server instances
--    (used by /api/auth/mfa/verify-custom).
ALTER TABLE IF EXISTS public.otp_codes ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
