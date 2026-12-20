import { redirect } from "next/navigation";
import { getCurrentPerson } from "@/lib/auth";
import { staffPinIsSet } from "@/lib/actions/cafe";
import { StaffPinForm } from "@/components/settings/staff-pin-form";
import { getNotifyEmails } from "@/lib/actions/notify-settings";
import { NotifyEmailsForm } from "@/components/settings/notify-emails-form";

export default async function SettingsPage() {
  const person = await getCurrentPerson();
  if (!person?.isAdmin) redirect("/dogs");

  const [pinIsSet, notifyEmails] = await Promise.all([staffPinIsSet(), getNotifyEmails()]);

  return (
    <div className="flex flex-col gap-4 p-4 pb-8">
      <h1 className="text-2xl font-extrabold" style={{ fontFamily: "var(--font-display)" }}>
        Settings
      </h1>

      <section className="bg-card border border-line rounded-[var(--radius)] p-4 flex flex-col gap-3">
        <h2 className="font-bold">Staff PIN</h2>
        <StaffPinForm pinIsSet={pinIsSet} />
      </section>

      <section className="bg-card border border-line rounded-[var(--radius)] p-4 flex flex-col gap-3">
        <h2 className="font-bold">Notification emails</h2>
        <NotifyEmailsForm current={notifyEmails} />
      </section>
    </div>
  );
}
