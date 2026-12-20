"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/shift", label: "Checklist" },
  { href: "/shift/roster", label: "Roster" },
  { href: "/shift/handover", label: "Handover log" },
  { href: "/shift/health", label: "Health concerns" },
];

/** The tabs across the top: big and blue so they are easy to see, the one
 *  you are on solid blue. Health concerns carries an orange circle with how
 *  many are waiting to be dealt with, and no circle when there are none. */
export function ShiftTabs({ openHealthCount }: { openHealthCount: number }) {
  const pathname = usePathname();

  return (
    <nav className="flex flex-wrap items-end gap-1.5 bg-background px-4 pt-2.5">
      {TABS.map((t) => {
        const active = t.href === "/shift" ? pathname === "/shift" : pathname.startsWith(t.href);
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-t-[14px] border-2 border-b-0 px-3.5 py-2.5 text-[17px] font-extrabold leading-6 ${
              active ? "border-brand bg-brand text-white" : "border-[#B9D9EE] bg-brand-tint text-brand-ink"
            }`}
          >
            {t.label}
            {t.href === "/shift/health" && openHealthCount > 0 && (
              <span className="rounded-full bg-[#F26B1D] px-2 text-white">
                {openHealthCount}
                <span className="sr-only"> not yet dealt with</span>
              </span>
            )}
          </Link>
        );
      })}
      {/* One tap over to the dog app, for everyone (Julie, 2 Oct): Swedish
          flag colours, blue with bold yellow writing, 17px, about 42px tall. */}
      <Link
        href="/dogs"
        className="mb-1.5 ml-auto inline-flex items-center gap-1.5 self-center rounded-full bg-[#006AA7] px-5 py-[9px] text-[17px] font-extrabold leading-6 text-[#FECC02]"
      >
        Dog app <span aria-hidden="true">&rarr;</span>
      </Link>
    </nav>
  );
}
