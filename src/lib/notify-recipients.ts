// Who gets CAPS's notification emails. Two addresses in org_settings, both
// set by an admin under Settings:
//   - admin_notification_email: new volunteer registrations
//   - homecare_notification_email (migration 54): jail break, foster and
//     adoption applications. Blank falls back to the admin address.
// Not a "use server" file: it takes a service-role client.
import { createAdminClient } from "@/lib/supabase/admin";
import { DEFAULT_ADMIN_EMAIL } from "@/lib/homecare";

export type NoticeKind = "volunteer" | "homecare";

export async function notificationRecipient(
  supabase: ReturnType<typeof createAdminClient>,
  kind: NoticeKind,
): Promise<string> {
  let { data, error } = await supabase
    .from("org_settings")
    .select("admin_notification_email, homecare_notification_email")
    .maybeSingle();

  // 42703 = migration 54 not applied yet: read the admin address only.
  if (error?.code === "42703") {
    ({ data, error } = await supabase.from("org_settings").select("admin_notification_email").maybeSingle());
  }
  if (error) console.error("notificationRecipient: org_settings read failed", error);

  const row = (data ?? {}) as { admin_notification_email?: string | null; homecare_notification_email?: string | null };
  const adminEmail = row.admin_notification_email?.trim() || DEFAULT_ADMIN_EMAIL;
  if (kind === "homecare") return row.homecare_notification_email?.trim() || adminEmail;
  return adminEmail;
}
