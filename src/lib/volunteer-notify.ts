// Emails for a new on-site volunteer registration (Paul, 2026-12-21): a
// welcome to the volunteer, and a notice to CAPS. Replaces the old Make
// "Welcome to the CAPS Team" email. Homecare and adoption have their own
// emails (homecare-notify.ts, adoption-notify.ts). Not a "use server" file:
// it takes a service-role client and is only called from registration.
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail, siteUrl } from "@/lib/email";
import { esc, shell } from "@/lib/homecare";
import { notificationRecipient } from "@/lib/notify-recipients";
import { VOLUNTEER_INTERESTS } from "@/lib/registration";

const CONTACT = "info@capeanimalprotectionshelter.org.au";

function interestLabels(codes: string[]): string[] {
  return codes.map((c) => VOLUNTEER_INTERESTS.find((i) => i.code === c)?.label ?? c);
}

/** Best-effort. Never throws, never fails the registration. */
export async function sendNewVolunteerEmails(opts: {
  supabase: ReturnType<typeof createAdminClient>;
  personId: string;
  firstName: string;
  name: string;
  email: string;
  phone: string;
  interests: string[];
  minor: boolean;
}): Promise<void> {
  try {
    const interests = interestLabels(opts.interests);
    const link = `${siteUrl()}/people/${opts.personId}`;

    // To the volunteer.
    const welcome = opts.minor
      ? {
          subject: "Thanks for registering with CAPS",
          text: [
            `Hi ${opts.firstName},`,
            "",
            "Thanks for registering to volunteer with Cape Animal Protection Shelter (CAPS).",
            "",
            "Because you're under 18, someone from CAPS needs to confirm your parent or guardian's consent before you can start at the shelter. We'll be in touch once that's done.",
            "",
            `If you have any questions, contact us at ${CONTACT}.`,
            "",
            "Warm regards,",
            "The CAPS Team",
          ].join("\n"),
          html: shell(
            `<p>Hi ${esc(opts.firstName)},</p>
<p>Thanks for registering to volunteer with Cape Animal Protection Shelter (CAPS).</p>
<p>Because you're under 18, someone from CAPS needs to confirm your parent or guardian's consent before you can start at the shelter. We'll be in touch once that's done.</p>
<p>If you have any questions, contact us at <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>
<p>Warm regards,<br>The CAPS Team</p>`,
          ),
        }
      : {
          subject: "Welcome to the CAPS team!",
          text: [
            `Hi ${opts.firstName},`,
            "",
            "We're delighted to welcome you to the Cape Animal Protection Shelter (CAPS) volunteer team. You're now registered as a CAPS volunteer.",
            "",
            "Next time you're at the shelter, check in with a caretaker and they'll set you up.",
            "",
            `If you have any questions, contact us at ${CONTACT}.`,
            "",
            "Thank you for giving your time to help the animals in our care.",
            "",
            "Warm regards,",
            "The CAPS Team",
          ].join("\n"),
          html: shell(
            `<p>Hi ${esc(opts.firstName)},</p>
<p>We're delighted to welcome you to the Cape Animal Protection Shelter (CAPS) volunteer team. You're now registered as a CAPS volunteer.</p>
<p>Next time you're at the shelter, check in with a caretaker and they'll set you up.</p>
<p>If you have any questions, contact us at <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>
<p>Thank you for giving your time to help the animals in our care.</p>
<p>Warm regards,<br>The CAPS Team</p>`,
          ),
        };

    // To CAPS.
    const to = await notificationRecipient(opts.supabase, "volunteer");
    const status = opts.minor ? "Under 18: confirm parent/guardian consent, then approve on their record." : "Active now.";
    const notice = {
      subject: `New volunteer: ${opts.name}${opts.minor ? " (under 18)" : ""}`,
      text: [
        `${opts.name} has registered as a CAPS volunteer.`,
        "",
        `Email: ${opts.email}`,
        `Phone: ${opts.phone}`,
        `Interested in: ${interests.join(", ") || "-"}`,
        "",
        status,
        "",
        `Their record: ${link}`,
      ].join("\n"),
      html: shell(
        `<p><strong>${esc(opts.name)}</strong> has registered as a CAPS volunteer.</p>
<p>Email: ${esc(opts.email)}<br>Phone: ${esc(opts.phone)}<br>Interested in: ${esc(interests.join(", ") || "-")}</p>
<p>${esc(status)}</p>
<p><a href="${esc(link)}">Open their record</a></p>`,
      ),
    };

    const [r1, r2] = await Promise.all([
      sendEmail({ to: opts.email, subject: welcome.subject, text: welcome.text, html: welcome.html }),
      sendEmail({ to, subject: notice.subject, text: notice.text, html: notice.html }),
    ]);
    if (!r1.ok) console.error("volunteer welcome email failed:", r1.error);
    if (!r2.ok) console.error("new volunteer notice failed:", r2.error);
  } catch (e) {
    console.error("sendNewVolunteerEmails threw:", e);
  }
}
