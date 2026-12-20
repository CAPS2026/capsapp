"use client";

import { useState, useTransition } from "react";
import { setNotifyEmails, type NotifyEmails } from "@/lib/actions/notify-settings";

export function NotifyEmailsForm({ current }: { current: NotifyEmails }) {
  const [volunteer, setVolunteer] = useState(current.volunteer);
  const [homecare, setHomecare] = useState(current.homecare);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [isPending, startTransition] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(false);
    startTransition(async () => {
      const res = await setNotifyEmails({ volunteer, homecare });
      if ("error" in res) setError(res.error);
      else setDone(true);
    });
  }

  const box = "h-11 px-3 rounded-[var(--radius)] border border-line";

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <p className="text-sm text-ink-muted">Where CAPS gets told about new registrations from the public form.</p>

      <label className="flex flex-col gap-1 text-sm font-semibold">
        New volunteers
        <input type="email" required value={volunteer} onChange={(e) => setVolunteer(e.target.value)} className={box} />
      </label>

      <label className="flex flex-col gap-1 text-sm font-semibold">
        Jail break, foster and adoption applications
        <input
          type="email"
          value={homecare}
          onChange={(e) => setHomecare(e.target.value)}
          disabled={!current.homecareReady}
          placeholder="Blank: same as new volunteers"
          className={box}
        />
        {!current.homecareReady && (
          <span className="text-xs font-normal text-warm-ink">Available once migration 54 is applied.</span>
        )}
      </label>

      {error && <p className="text-sm text-danger">{error}</p>}
      {done && <p className="text-sm text-ok">Saved.</p>}

      <button
        type="submit"
        disabled={isPending}
        className="h-11 rounded-[var(--radius)] bg-brand text-white font-bold disabled:opacity-60"
      >
        {isPending ? "Saving…" : "Save"}
      </button>
    </form>
  );
}
