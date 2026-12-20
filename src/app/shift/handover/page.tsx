import { redirect } from "next/navigation";
import { getCurrentPerson } from "@/lib/auth";
import { getActiveShiftPerson } from "@/lib/shift-identity";
import { getHandoverNotes } from "@/lib/shift-data";
import { HandoverLog } from "@/components/shift/handover-log";

/** Handover notes only, so they start at the top of the page. Health
 *  concerns have their own tab (/shift/health). */
export default async function HandoverPage() {
  const [active, me] = await Promise.all([getActiveShiftPerson(), getCurrentPerson()]);
  // Caretakers pick their name first. Admins can come straight here.
  if (!active && !me?.isAdmin) redirect("/shift");

  const notes = await getHandoverNotes();
  // Notes ticked off more than 3 days ago are folded away.
  const foldBefore = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

  return (
    <div className="max-w-2xl">
      <HandoverLog notes={notes} foldBefore={foldBefore} />
    </div>
  );
}
