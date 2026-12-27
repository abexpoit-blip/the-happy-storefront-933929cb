-- High Security Hardening Migration (applied to live DB)
-- 1. Revoke dangerous client-callable EXECUTE privileges on server-only / legacy RPCs
REVOKE ALL ON FUNCTION public.settle_card_check(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_card_check(uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.run_card_checks(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_card_checks(uuid[]) TO service_role;

REVOKE ALL ON FUNCTION public.award_referral_bonus(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.award_referral_bonus(uuid) TO service_role;

-- 2. Remove direct client INSERT into orders / order_items
DROP POLICY IF EXISTS "Users create own orders" ON public.orders;
DROP POLICY IF EXISTS "Users insert own order items" ON public.order_items;

-- 3. Enable RLS on update_bot_subscribers
ALTER TABLE public.update_bot_subscribers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins manage update_bot_subscribers" ON public.update_bot_subscribers;
CREATE POLICY "Admins manage update_bot_subscribers"
  ON public.update_bot_subscribers
  FOR ALL
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::app_role))
  WITH CHECK (public.has_role(auth.uid(), 'admin'::app_role));

-- 4. Prevent NaN & out-of-range amounts
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_balance_not_nan;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_balance_not_nan
  CHECK (balance <> 'NaN'::numeric AND bonus_balance <> 'NaN'::numeric);

ALTER TABLE public.deposits DROP CONSTRAINT IF EXISTS deposits_amount_sane;
ALTER TABLE public.deposits ADD CONSTRAINT deposits_amount_sane
  CHECK (amount >= 1 AND amount <= 100000 AND amount <> 'NaN'::numeric) NOT VALID;

-- 5. Protect sensitive profile columns against non-admin client writes
CREATE OR REPLACE FUNCTION public.protect_profiles_sensitive_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.balance = 'NaN'::numeric OR NEW.bonus_balance = 'NaN'::numeric THEN
    RAISE EXCEPTION 'invalid_numeric_balance';
  END IF;

  IF current_user IN ('authenticated', 'anon') THEN
    IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
      IF TG_OP = 'INSERT' THEN
        NEW.balance := 0;
        NEW.bonus_balance := 0;
        NEW.check_credits := 0;
        NEW.blocked := false;
      ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.balance IS DISTINCT FROM OLD.balance
           OR NEW.bonus_balance IS DISTINCT FROM OLD.bonus_balance
           OR NEW.check_credits IS DISTINCT FROM OLD.check_credits
           OR NEW.blocked IS DISTINCT FROM OLD.blocked
           OR NEW.referred_by IS DISTINCT FROM OLD.referred_by THEN
          RAISE EXCEPTION 'forbidden_profile_column_update';
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profiles_sensitive_columns ON public.profiles;
CREATE TRIGGER trg_protect_profiles_sensitive_columns
BEFORE INSERT OR UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.protect_profiles_sensitive_columns();

-- 6. Block banned users from creating orders
CREATE OR REPLACE FUNCTION public.block_banned_user_orders()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.user_id AND blocked = true) THEN
    RAISE EXCEPTION 'account_banned';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_banned_user_orders ON public.orders;
CREATE TRIGGER trg_block_banned_user_orders
BEFORE INSERT ON public.orders
FOR EACH ROW
EXECUTE FUNCTION public.block_banned_user_orders();
