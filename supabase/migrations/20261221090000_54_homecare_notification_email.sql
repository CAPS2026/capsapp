-- 54: a separate address for homecare (jail break / foster) and adoption
-- notices, so they can go to the person who handles them (Shayna) while
-- new-volunteer notices keep going to admin_notification_email.
-- Blank = fall back to admin_notification_email. Set both in the app under
-- Settings (admin only).
alter table org_settings add column if not exists homecare_notification_email text;
