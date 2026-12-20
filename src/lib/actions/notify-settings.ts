"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getCurrentPerson } from "@/lib/auth";

export type NotifyEmails = { volunteer: string; homecare: string; homecareReady: boolean };

/** Current notice addresses. `homecareReady` is false until migration 54 is applied. */
export async function getNotifyEmails(): Promise<NotifyEmails> {
  // A "use server" export is callable from any browser, so check first.
  const person = await getCurrentPerson();
  if (!person?.isAdmin) return { volunteer: "", homecare: "", homecareReady: false };
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("org_settings")
    .select("admin_notification_email, homecare_notification_email")
    .maybeSingle();
  if (error?.code === "42703") {
    const { data: d2 } = await admin.from("org_settings").select("admin_notification_email").maybeSingle();
    return { volunteer: (d2?.admin_notification_email as string | null) ?? "", homecare: "", homecareReady: false };
  }
  return {
    volunteer: (data?.admin_notification_email as string | null) ?? "",
    homecare: (data?.homecare_notification_email as string | null) ?? "",
    homecareReady: true,
  };
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Admin only. Blank homecare address = use the volunteer (admin) address. */
export async function setNotifyEmails(input: {
  volunteer: string;
  homecare: string;
}): Promise<{ ok: true } | { error: string }> {
  const person = await getCurrentPerson();
  if (!person?.isAdmin) return { error: "Admin only." };

  const volunteer = input.volunteer.trim().toLowerCase();
  const homecare = input.homecare.trim().toLowerCase();
  if (!EMAIL.test(volunteer)) return { error: "Please give a valid email for new volunteer notices." };
  if (homecare && !EMAIL.test(homecare)) return { error: "The homecare and adoption email doesn't look right." };

  // org_settings is one row with a staff-only update policy; the signed-in
  // admin's client may write it.
  const supabase = await createClient();
  const { error } = await supabase
    .from("org_settings")
    .update({ admin_notification_email: volunteer, homecare_notification_email: homecare || null })
    .eq("id", true);
  if (error) {
    if (error.code === "42703" || error.code === "PGRST204")
      return { error: "The database update (migration 54) hasn't been applied yet." };
    return { error: error.message };
  }
  revalidatePath("/settings");
  return { ok: true };
}
