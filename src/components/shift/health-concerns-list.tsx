"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { resolveHealthConcern } from "@/lib/actions/shift";
import { PART_LABEL, clockTime, parseYmd } from "@/lib/shift";
import type { HealthConcernRow } from "@/lib/shift-data";
import { PhotoThumbs } from "@/components/shift/photo-thumbs";

const sameDog = (a: string | null, b: string | null) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/** The Health concerns tab. Waiting ones at the top; once an admin marks one
 *  as dealt with it moves into the "Dealt with" archive, which stays closed
 *  until tapped and can be narrowed to one dog. Everyone sees both; only
 *  admins can mark one as dealt with, with an optional note of what was
 *  done. */
export function HealthConcernsList({ concerns, isAdmin }: { concerns: HealthConcernRow[]; isAdmin: boolean }) {
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [dog, setDog] = useState<string | null>(null);

  const waiting = concerns.filter((c) => !c.resolvedAt);
  const dealt = concerns.filter((c) => c.resolvedAt);
  // One button per dog, however the name was capitalised.
  const dogs = dealt
    .map((c) => c.dogName?.trim() ?? "")
    .filter((n, i, all) => n !== "" && all.findIndex((x) => sameDog(x, n)) === i)
    .sort((a, b) => a.localeCompare(b));
  const shown = dog === null ? dealt : dealt.filter((c) => sameDog(c.dogName, dog));

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <h2 className="m-0 text-base font-extrabold" style={{ fontFamily: "var(--font-display)" }}>
          Waiting for Shayna{waiting.length > 0 ? ` (${waiting.length})` : ""}
        </h2>
        {waiting.length === 0 && <p className="m-0 text-sm text-ink-muted">No health concerns waiting.</p>}
        {waiting.map((c) => (
          <Concern key={c.id} c={c} isAdmin={isAdmin} />
        ))}
      </section>

      {dealt.length > 0 && (
        <section className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={archiveOpen}
            onClick={() => setArchiveOpen((v) => !v)}
            className="flex min-h-12 w-full items-center justify-between rounded-[var(--radius)] border-2 border-ok bg-card px-4 text-[17px] font-extrabold text-[#2F7D53]"
          >
            <span>Dealt with ({dealt.length})</span>
            <span>
              {archiveOpen ? "Hide" : "Show"} <span aria-hidden="true">{archiveOpen ? "▴" : "▾"}</span>
            </span>
          </button>
          {archiveOpen && (
            <>
              {dogs.length > 1 && (
                <div className="flex flex-wrap gap-1.5 py-1">
                  {[null, ...dogs].map((d) => (
                    <button
                      key={d ?? "all"}
                      type="button"
                      aria-pressed={dog === d}
                      onClick={() => setDog(d)}
                      className={`min-h-10 rounded-full border px-4 text-sm font-extrabold ${
                        dog === d ? "border-brand bg-brand text-white" : "border-line-cool bg-card text-brand-ink"
                      }`}
                    >
                      {d ?? "All dogs"}
                    </button>
                  ))}
                </div>
              )}
              {shown.map((c) => (
                <Concern key={c.id} c={c} isAdmin={isAdmin} />
              ))}
            </>
          )}
        </section>
      )}
    </div>
  );
}

function Concern({ c, isAdmin }: { c: HealthConcernRow; isAdmin: boolean }) {
  const router = useRouter();
  const [marking, setMarking] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const day = parseYmd(c.date).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" });

  function save() {
    setError(null);
    startTransition(async () => {
      const r = await resolveHealthConcern(c.id, note);
      if (r.error) setError(r.error);
      else {
        setMarking(false);
        router.refresh();
      }
    });
  }

  return (
    <div
      className={`flex flex-col gap-1.5 rounded-[var(--radius)] border p-3 ${
        c.resolvedAt ? "border-line bg-card" : "border-[#E2725B] bg-[#FCEDE8]"
      }`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="m-0 text-sm font-extrabold">
          {c.urgent && <span className="mr-1 text-danger">URGENT</span>}
          {c.dogName ?? "Dog not named"}
        </p>
        <span className="text-xs font-semibold text-ink-muted">
          {c.personName}, {day} {PART_LABEL[c.part].toLowerCase()}, {clockTime(c.createdAt)}
        </span>
      </div>
      <p className="m-0 whitespace-pre-wrap text-sm">{c.body}</p>
      <PhotoThumbs urls={c.photoUrls} />

      {c.resolvedAt ? (
        <p className="m-0 text-xs font-semibold text-ok">
          Dealt with{c.resolvedByName ? ` by ${c.resolvedByName}` : ""},{" "}
          {new Date(c.resolvedAt).toLocaleDateString("en-AU", { timeZone: "Australia/Brisbane", day: "numeric", month: "short" })}
          {c.resolvedNote ? `: ${c.resolvedNote}` : ""}
        </p>
      ) : isAdmin ? (
        marking ? (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1 text-xs font-bold">
              What was done? (optional)
              <textarea
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="rounded-[var(--radius)] border border-line-cool bg-white px-3 py-2 text-sm font-normal"
              />
            </label>
            {error && <p className="m-0 text-sm font-semibold text-danger">{error}</p>}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={isPending}
                onClick={save}
                className="h-10 rounded-[var(--radius)] bg-brand px-4 text-sm font-bold text-white disabled:opacity-50"
              >
                {isPending ? "Saving…" : "Mark as dealt with"}
              </button>
              <button
                type="button"
                onClick={() => setMarking(false)}
                className="h-10 rounded-[var(--radius)] border border-line px-3 text-sm font-bold text-ink-muted"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setMarking(true)}
            className="h-9 self-start rounded-[var(--radius)] border-[1.5px] border-brand px-3 text-sm font-bold text-brand-ink"
          >
            Mark as dealt with
          </button>
        )
      ) : (
        <p className="m-0 text-xs font-semibold text-warm-ink">Not yet dealt with</p>
      )}
    </div>
  );
}
