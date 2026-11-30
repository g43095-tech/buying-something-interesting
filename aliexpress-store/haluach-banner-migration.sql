-- חיבור אתר "המדף" לבאנר בערוץ הלוח
-- הרצה בטוחה חוזרת ב-Supabase SQL Editor

ALTER TABLE public.shop_products
  ADD COLUMN IF NOT EXISTS channel_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS channel_status TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS channel_affiliate_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS channel_sub_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS channel_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS channel_published_at TIMESTAMPTZ;

ALTER TABLE public.shop_products DROP CONSTRAINT IF EXISTS shop_products_channel_status_check;
ALTER TABLE public.shop_products
  ADD CONSTRAINT shop_products_channel_status_check
  CHECK (channel_status IN ('none', 'pending', 'approved', 'rejected', 'paused'));

CREATE INDEX IF NOT EXISTS idx_shop_products_channel
  ON public.shop_products (channel_status, channel_enabled, channel_approved_at DESC);

ALTER TABLE public.shop_approvals DROP CONSTRAINT IF EXISTS shop_approvals_action_check;
ALTER TABLE public.shop_approvals
  ADD CONSTRAINT shop_approvals_action_check
  CHECK (action IN (
    'approve', 'reject', 'delete', 'edit', 'approve_all',
    'channel_approve', 'channel_reject', 'channel_pause', 'channel_resume'
  ));

CREATE OR REPLACE VIEW public.shop_haluach_banner AS
SELECT id, title, description, image_url, price, original_price,
       discount_percent, channel_affiliate_url, channel_sub_id,
       channel_approved_at
FROM public.shop_products
WHERE status = 'approved'
  AND channel_status = 'approved'
  AND channel_enabled = TRUE
  AND COALESCE(channel_affiliate_url, '') <> '';

GRANT SELECT ON public.shop_haluach_banner TO anon, authenticated, service_role;
