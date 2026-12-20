import { redirect } from "next/navigation";
import { getCurrentPerson } from "@/lib/auth";
import { getActiveShiftPerson } from "@/lib/shift-identity";
import { getHealthConcerns } from "@/lib/shift-data";
import { HealthConcernsList } from "@/components/shift/health-concerns-list";

/** The Health concerns tab: the ones waiting for Shayna, then the archive
 *  of those already dealt with. Staff and admins see the same list. */
export default async function HealthConcernsPage() {
  const [active, me] = await Promise.all([getActiveShiftPerson(), getCurrentPerson()]);
  // Caretakers pick their name first. Admins (on their own phone or
  // computer) can come straight here to see and deal with health concerns.
  if (!active && !me?.isAdmin) redirect("/shift");

  const concerns = await getHealthConcerns();
  return (
    <div className="max-w-2xl">
      <HealthConcernsList concerns={concerns} isAdmin={me?.isAdmin ?? false} />
    </div>
  );
}
