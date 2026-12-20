// The end-of-shift email: one per session (date + part), covering
// everyone who worked it, sent once the session's finish time has passed
// and the last open shift on it has closed (see maybeSendShiftEmail, called
// from endShift, the auto-close check and the scheduled checks). Recipients come from
// org_settings.staff_shift_email_recipients, never from this file.
//
// It lists: what each person did, whether they were late, finished early
// or stayed on, every task still outstanding, the handover log entries
// and any health concerns raised. (Health concerns are also emailed the
// moment they are raised, see sendHealthConcernEmail.)

import { sendEmail, siteUrl } from "@/lib/email";
import { HEALTH_LINK_DAYS } from "@/lib/health-link";
import { signPhotoPaths } from "@/lib/shift-photos";
import { COURSE_LINK_DAYS } from "@/lib/medication-link";
import { shiftDb } from "@/lib/shift-db";
import { DOSE_REASON_LABEL, VET_KIND_LABEL, getDueDoses, getVetAppointments, getVolunteerCount } from "@/lib/care-data";
import {
  PART_LABEL,
  isChartMedicine,
  CATEGORY_LABEL,
  SHELTER_TZ,
  clockTime,
  parseYmd,
  sessionInstant,
  shelterToday,
  shiftDay,
  hhmm,
  type Part,
} from "@/lib/shift";
import {
  autocloseStaleShifts,
  ensureRosterSession,
  getHealthConcernRecipients,
  getSessionHandover,
  getSessionHealthConcerns,
  getSessionShifts,
  getSessionTasks,
  getShiftEmailRecipients,
  getShiftSettings,
  getUnattendedSessions,
  hasOpenShiftsForSession,
  type SessionHandoverRow,
  type SessionHealthConcern,
  type SessionShiftRow,
  type SessionTasksRow,
} from "@/lib/shift-data";

export type PersonBlock = {
  name: string;
  /** Null for someone who ticked tasks but never signed in to this session. */
  startedAt: string | null;
  endedAt: string | null;
  /** Plain-English lines: on time or late, full shift or early, overtime. */
  status: string[];
  /** Things worth attention (off site, covering, closed automatically). */
  flags: string[];
  done: string[];
  notNeeded: string[];
  extraDone: string[];
};

export type EmailPreview = {
  date: string;
  part: Part;
  people: PersonBlock[];
  outstanding: string[];
  handover: SessionHandoverRow[];
  health: SessionHealthConcern[];
  /** How many volunteers came (null: not entered). */
  volunteers: number | null;
  /** Each dose due this shift: given, not given, or not recorded. */
  meds: { text: string; problem: boolean }[];
  /** This shift's vet appointments. */
  vet: string[];
  /** Ticks that came faster than the task can be done (see quickTicks). */
  checks: string[];
  /** False when nobody's configured to receive it (so preview still works). */
  hasRecipients: boolean;
};

/** How long the photo links in the end-of-shift email keep working. */
const SHIFT_EMAIL_PHOTO_DAYS = 14;

type Built = Pick<EmailPreview, "people" | "outstanding" | "handover" | "health" | "volunteers" | "meds" | "vet" | "checks">;

function timeLabel(iso: string) {
  return clockTime(iso);
}

function dayShort(date: string) {
  return parseYmd(date).toLocaleDateString("en-AU", { weekday: "short" });
}

/** "Fri 26 Sept, 7:10am", shelter time, for a moment that may not be on
 *  the shift's own day. */
function whenLabel(iso: string) {
  const day = new Date(iso).toLocaleDateString("en-AU", {
    timeZone: SHELTER_TZ,
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  return `${day}, ${clockTime(iso)}`;
}

/** The status lines for one person's shift: late or on time, full shift
 *  or finished early, any overtime. `graceMin` is the same grace period
 *  the app uses everywhere (10 minutes), inside which nothing is flagged. */
function statusLines(s: SessionShiftRow, graceMin: number): string[] {
  const lines: string[] = [];

  // Nobody signed in at the time; the shift was typed in afterwards. Say so
  // plainly, with the times they gave, rather than judging it like a live
  // sign-in (there was no sign-in to be late for, or early out of).
  if (s.enteredAfterwardsReason) {
    lines.push(
      `Did not sign in at the time. Shift entered afterwards (${whenLabel(s.createdAt)}), reason: ${s.enteredAfterwardsReason}`,
    );
    if (s.lateMinutes && s.lateMinutes > graceMin) lines.push(`Started ${s.lateMinutes} min after the rostered start`);
    if (s.endedAt) {
      const endsAt = sessionInstant(s.date, s.sessionEnds).getTime();
      const diff = Math.round((new Date(s.endedAt).getTime() - endsAt) / 60000);
      if (diff < -graceMin) lines.push(`Finished ${-diff} min before the rostered end`);
      else if (diff > graceMin) lines.push(`Finished ${diff} min after the rostered end`);
    }
    return lines;
  }

  if (s.lateMinutes && s.lateMinutes > graceMin) {
    lines.push(
      `Late: signed in ${s.lateMinutes} min after the rostered start${s.lateReason ? `, reason: ${s.lateReason}` : ", no reason given"}`,
    );
  } else {
    lines.push("On time");
  }

  if (s.reopenedAt) {
    lines.push(`Shift ended, then reopened at ${timeLabel(s.reopenedAt)} because they were still working`);
  }

  if (!s.endedAt) {
    lines.push("Still signed in");
    return lines;
  }

  const endsAt = sessionInstant(s.date, s.sessionEnds).getTime();
  const extended = (s.extendedMinutes ?? 0) * 60000;
  const out = new Date(s.endedAt).getTime();

  if (s.extendedMinutes) {
    lines.push(
      `Stayed ${s.extendedMinutes} min past the rostered end${s.extendedReason ? `, reason: ${s.extendedReason}` : ""}`,
    );
  }
  if (s.autoClosed) {
    lines.push(
      s.reopenedAt
        ? "Shift closed automatically at their last activity, no manual sign-out"
        : "Shift closed automatically at the rostered end, no manual sign-out",
    );
  } else {
    const earlyMin = Math.round((endsAt + extended - out) / 60000);
    if (earlyMin > graceMin) {
      lines.push(`Finished ${earlyMin} min early${s.endedEarlyReason ? `, reason: ${s.endedEarlyReason}` : ", no reason given"}`);
    } else if (!s.extendedMinutes) {
      const overMin = Math.round((out - endsAt) / 60000);
      lines.push(
        overMin > graceMin ? `Full shift, then stayed ${overMin} min past the rostered end (not logged as overtime)` : "Full shift",
      );
    } else {
      lines.push("Full shift");
    }
  }
  return lines;
}

/** A completed task's line in the email. A task from an earlier shift, or
 *  one ticked well after this shift finished, says so and when it was
 *  ticked, so a morning task ticked at 3:49pm never reads as if it was done
 *  on time by the afternoon shift. */
function doneLabel(t: SessionTasksRow, date: string, endsAtMs: number, graceMin: number): string {
  // Any note typed on the task shows beside it (Julie, 1 Oct: notes on
  // ticked tasks, such as "Monthly meds given", were being left out).
  const note = t.note ? `: ${t.note}` : "";
  if (!t.actionedAt) return `${t.title}${note}`;
  const sameDay =
    new Intl.DateTimeFormat("en-CA", { timeZone: SHELTER_TZ }).format(new Date(t.actionedAt)) === date;
  const when = sameDay ? clockTime(t.actionedAt) : whenLabel(t.actionedAt);
  if (t.carriedOver) {
    // A leftover from an earlier shift: the note on it is that shift's reason
    // for not doing it, so say so ("Not done Fri morning: ..."), not as if it
    // were a reason for ticking it.
    const origin = t.date === date ? `this ${t.part}` : `${dayShort(t.date)} ${t.part}`;
    if (t.note) return `${t.title} (Not done ${origin}: ${t.note}. Ticked ${when})`;
    return `${t.title} (${origin} task, ticked at ${when})`;
  }
  if (new Date(t.actionedAt).getTime() > endsAtMs + graceMin * 60000) {
    return `${t.title} (ticked at ${when}, after the shift)${note}`;
  }
  return `${t.title}${note}`;
}

/** Tasks that take real time (feeding, cleaning the kennels, the cookers):
 *  one ticked within this many minutes of the person signing in cannot have
 *  been done, so the email says so and Shayna knows where to look. Batch
 *  ticking at the end of a shift is normal and is not flagged. */
const QUICK_TICK_MINUTES = 10;
const TAKES_TIME = [
  /^Complete (morning|afternoon) feed/,
  /^Scoop poop/,
  /hosed and disinfected/,
  /^Wash food bowls/,
  /^Drains cleaned/,
  /^Lift astro turf/,
  /^Replace linen/,
  /^Shred meat/,
  /^Clean cookers/,
];

function quickTicks(tasks: SessionTasksRow[], shifts: SessionShiftRow[], shown: (name: string) => string): string[] {
  const out: { at: number; text: string }[] = [];
  for (const t of tasks) {
    if (t.status !== "done" || t.carriedOver || t.isExtra || !t.actionedAt || !t.actionedByName) continue;
    if (!TAKES_TIME.some((re) => re.test(t.title))) continue;
    const starts = shifts.filter((s) => s.personKey === t.actionedByName).map((s) => new Date(s.startedAt).getTime());
    if (starts.length === 0) continue;
    const at = new Date(t.actionedAt).getTime();
    const minutes = (at - Math.min(...starts)) / 60000;
    if (minutes < 0 || minutes >= QUICK_TICK_MINUTES) continue;
    const secs = Math.round(minutes * 60);
    const label = secs < 90 ? `${secs} seconds` : `${Math.round(minutes)} minutes`;
    out.push({ at, text: `${shown(t.actionedByName)}: "${t.title.split(". ")[0]}" was ticked ${label} after signing in` });
  }
  return out.sort((a, b) => a.at - b.at).map((o) => o.text);
}

function buildBlocks(
  date: string,
  shifts: SessionShiftRow[],
  tasks: SessionTasksRow[],
  handover: SessionHandoverRow[],
  health: SessionHealthConcern[],
  radiusM: number,
  graceMin: number,
  endsAtMs: number,
): Pick<Built, "people" | "outstanding" | "handover" | "health" | "checks"> {
  const people = new Map<string, PersonBlock>();
  // Ticks carry the plain name from people; a guest's shift shows the name
  // they typed. This sends "Guest" ticks to that guest's block.
  const shownAs = new Map<string, string>();
  for (const s of shifts) shownAs.set(s.personKey, s.personName);
  const shown = (name: string) => shownAs.get(name) ?? name;
  for (const s of shifts) {
    const flags: string[] = [];
    if (!s.rostered) flags.push("Covering, not on the roster");
    if (s.distanceM != null && s.distanceM > radiusM) flags.push(`Signed in ${(s.distanceM / 1000).toFixed(1)}km from the shelter`);
    const existing = people.get(s.personName);
    if (existing) {
      // The same person signed in twice in one session: one block, both
      // sets of lines, rather than the second wiping out the first.
      existing.status.push(...statusLines(s, graceMin));
      existing.flags.push(...flags);
      existing.endedAt = s.endedAt;
      continue;
    }
    people.set(s.personName, {
      name: s.personName,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      status: statusLines(s, graceMin),
      flags,
      done: [],
      notNeeded: [],
      extraDone: [],
    });
  }

  const blockFor = (raw: string): PersonBlock => {
    const name = shown(raw);
    let p = people.get(name);
    if (!p) {
      p = { name, startedAt: null, endedAt: null, status: [], flags: [], done: [], notNeeded: [], extraDone: [] };
      people.set(name, p);
    }
    return p;
  };

  // Completed tasks are just the task, one per line under the person who
  // did it. Outstanding ones carry their section, whether they came from an
  // earlier shift, and who (if anyone) had claimed them.
  const outstanding: string[] = [];
  for (const t of tasks) {
    if (t.missed && t.status === "not_required") {
      // Closed as "can't be done now": listed with the tasks not completed,
      // never as done.
      const origin = t.date === date ? `this ${t.part}` : `${dayShort(t.date)} ${t.part}`;
      outstanding.push(`${t.title} (MISSED, from ${origin}, can't be done now${t.note ? `: ${t.note}` : ""})`);
    } else if (t.status === "done" && t.actionedByName) {
      (t.isExtra ? blockFor(t.actionedByName).extraDone : blockFor(t.actionedByName).done).push(
        doneLabel(t, date, endsAtMs, graceMin),
      );
    } else if (t.status === "not_required" && t.actionedByName) {
      blockFor(t.actionedByName).notNeeded.push(doneLabel(t, date, endsAtMs, graceMin));
    } else if (t.status === "open") {
      const from = t.carriedOver ? `, from ${t.date === date ? "this morning" : dayShort(t.date)}` : "";
      // Any note shows. On a required task it is the reason it was not done
      // (asked at END SHIFT, with the name of whoever gave it).
      const optional = !t.required && !t.isExtra && !t.isHealth ? ", optional" : "";
      const why = t.note ? (t.required ? `, not done because: ${t.note}` : `, note: ${t.note}`) : t.required && !t.isExtra ? ", no reason given" : "";
      const claim = `${t.claimedByName ? `, claimed by ${t.claimedByName}` : ""}${optional}${why}`;
      const detail = `${from}${claim}`.replace(/^, /, "");
      const label = t.category
        ? `${t.title} (${CATEGORY_LABEL[t.category]}${from}${claim})`
        : t.isExtra
          ? `${t.title} (extra${from}${claim})`
          : detail
            ? `${t.title} (${detail})`
            : t.title;
      outstanding.push(label);
    }
  }

  return { people: [...people.values()], outstanding, handover, health, checks: quickTicks(tasks, shifts, shown) };
}

function textBody(date: string, part: Part, b: Built, updateNote?: string): string {
  const day = parseYmd(date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
  const lines = [...(updateNote ? [updateNote, ""] : []), `${PART_LABEL[part]} shift, ${day}`, ""];

  lines.push(`VOLUNTEERS THIS SHIFT: ${b.volunteers ?? "not entered"}`, "");

  if (b.meds.length) {
    lines.push("MEDICATIONS");
    for (const m of b.meds) lines.push(`  ${m.problem ? "! " : ""}${m.text}`);
    lines.push("");
  }

  if (b.vet.length) {
    lines.push("VET");
    for (const v of b.vet) lines.push(`  ${v}`);
    lines.push("");
  }

  if (b.health.length) {
    lines.push("HEALTH CONCERNS");
    for (const h of b.health) {
      lines.push(`  ${h.urgent ? "URGENT: " : ""}${h.dogName ? `${h.dogName}: ` : ""}${h.body} (${h.personName}, ${timeLabel(h.createdAt)})`);
      for (const u of h.photoUrls ?? []) lines.push(`    Photo: ${u}`);
    }
    lines.push("");
  }

  if (b.checks.length) {
    lines.push("WORTH CHECKING (ticked faster than the task can be done)");
    for (const c of b.checks) lines.push(`  - ${c}`);
    lines.push("");
  }

  for (const p of b.people) {
    lines.push(
      p.startedAt
        ? `${p.name} (signed in ${timeLabel(p.startedAt)}${p.endedAt ? `, out ${timeLabel(p.endedAt)}` : ", still signed in"})`
        : `${p.name} (not signed in to this shift)`,
    );
    for (const s of p.status) lines.push(`  ${s}`);
    for (const f of p.flags) lines.push(`  ! ${f}`);
    const list = (heading: string, items: string[]) => {
      if (!items.length) return;
      lines.push("", `  ${heading} (${items.length})`);
      for (const i of items) lines.push(`    - ${i}`);
    };
    list("Tasks completed", p.done);
    list("Not needed", p.notNeeded);
    list("Extra tasks, off the checklist", p.extraDone);
    if (!p.done.length && !p.notNeeded.length && !p.extraDone.length) lines.push("", "  No tasks completed.");
    lines.push("");
  }

  lines.push(`TASKS NOT COMPLETED (${b.outstanding.length})`);
  if (b.outstanding.length) for (const o of b.outstanding) lines.push(`  - ${o}`);
  else lines.push("  Every task was completed.");
  lines.push("");

  lines.push("HANDOVER LOG");
  if (b.handover.length) {
    for (const h of b.handover) {
      lines.push(`  ${h.personName}, ${timeLabel(h.createdAt)}: ${h.body}`);
      for (const u of h.photoUrls ?? []) lines.push(`    Photo: ${u}`);
    }
  } else {
    lines.push("  No handover notes this shift.");
  }

  return lines.join("\n");
}

function htmlBody(date: string, part: Part, b: Built, updateNote?: string): string {
  const day = parseYmd(date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const h3 = (s: string) => `<h3 style="font-family:sans-serif;font-size:14px;color:#2C2C2A;margin:18px 0 8px;">${s}</h3>`;

  const photos = (urls: string[] | undefined, border: string) =>
    urls?.length
      ? `<p style="margin:6px 0 0;">${urls
          .map((u) => `<a href="${u}" style="margin-right:6px;"><img src="${u}" alt="Photo" width="120" style="width:120px;border-radius:8px;border:1px solid ${border};" /></a>`)
          .join("")}</p>`
      : "";

  const health = b.health.length
    ? `<div style="border:1px solid #E2725B;background:#FCEDE8;border-radius:10px;padding:14px;margin-bottom:12px;">
        <p style="margin:0 0 6px;font-weight:800;color:#9A3A26;">Health concerns</p>
        ${b.health
          .map(
            (h) =>
              `<p style="margin:4px 0;font-size:14px;">${h.urgent ? "<b>URGENT</b> " : ""}${h.dogName ? `<b>${esc(h.dogName)}:</b> ` : ""}${esc(h.body)} <span style="color:#6B6B68;font-size:12px;">(${esc(h.personName)}, ${timeLabel(h.createdAt)})</span></p>${photos(h.photoUrls, "#E2725B")}`,
          )
          .join("")}
      </div>`
    : "";

  const checks = b.checks.length
    ? `<div style="border:1px solid #F0D69A;background:#FEF3DC;border-radius:10px;padding:14px;margin-bottom:12px;">
        <p style="margin:0 0 6px;font-weight:800;color:#8A5A00;">Worth checking</p>
        <p style="margin:0 0 6px;font-size:12px;color:#6B6B68;">Ticked faster than the task can be done.</p>
        <ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;">${b.checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
      </div>`
    : "";

  const meds = b.meds.length
    ? `<div style="border:1px solid #E9B8CF;background:#FBE9F1;border-radius:10px;padding:14px;margin-bottom:12px;">
        <p style="margin:0 0 6px;font-weight:800;color:#7E1F4A;">Medications</p>
        <ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;">${b.meds
          .map((m) => `<li${m.problem ? ' style="color:#B42318;font-weight:700;"' : ""}>${esc(m.text)}</li>`)
          .join("")}</ul>
      </div>`
    : "";

  const vet = b.vet.length
    ? `<div style="border:1px solid #E9B8CF;border-radius:10px;padding:14px;margin-bottom:12px;">
        <p style="margin:0 0 6px;font-weight:800;color:#7E1F4A;">Vet</p>
        <ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;">${b.vet.map((v) => `<li>${esc(v)}</li>`).join("")}</ul>
      </div>`
    : "";

  const taskList = (heading: string, items: string[]) =>
    items.length
      ? `<p style="margin:12px 0 4px;font-size:13px;font-weight:800;color:#2C2C2A;">${heading} (${items.length})</p>
         <ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`
      : "";

  const person = (p: PersonBlock) => `
    <div style="border:1px solid #E0DDD6;border-radius:10px;padding:14px;margin-bottom:12px;">
      <p style="margin:0 0 6px;font-weight:800;color:#2C2C2A;">
        ${esc(p.name)} <span style="font-weight:600;color:#6B6B68;font-size:13px;">
          ${p.startedAt ? `signed in ${timeLabel(p.startedAt)}${p.endedAt ? `, out ${timeLabel(p.endedAt)}` : ", still signed in"}` : "not signed in to this shift"}
        </span>
      </p>
      ${p.status.map((s) => `<p style="margin:4px 0;font-size:13px;color:#2C2C2A;">${esc(s)}</p>`).join("")}
      ${p.flags.map((f) => `<p style="margin:4px 0;color:#C1800F;font-size:13px;">${esc(f)}</p>`).join("")}
      ${taskList("Tasks completed", p.done)}
      ${taskList("Not needed", p.notNeeded)}
      ${taskList("Extra tasks, off the checklist", p.extraDone)}
      ${!p.done.length && !p.notNeeded.length && !p.extraDone.length ? `<p style="margin:10px 0 0;font-size:14px;color:#6B6B68;">No tasks completed.</p>` : ""}
    </div>`;

  const outstanding = b.outstanding.length
    ? `<div style="border:1px solid #F0D69A;background:#FEF3DC;border-radius:10px;padding:14px;">
        <ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;">${b.outstanding.map((o) => `<li>${esc(o)}</li>`).join("")}</ul>
      </div>`
    : `<p style="margin:0;font-size:14px;color:#6B6B68;">Every task was completed.</p>`;

  const handover = b.handover.length
    ? b.handover
        .map(
          (h) =>
            `<p style="margin:4px 0;font-size:14px;"><b>${esc(h.personName)}</b> <span style="color:#6B6B68;font-size:12px;">${timeLabel(h.createdAt)}</span><br><span style="white-space:pre-line;">${esc(h.body)}</span></p>${photos(h.photoUrls, "#E0DDD6")}`,
        )
        .join("")
    : `<p style="margin:0;font-size:14px;color:#6B6B68;">No handover notes this shift.</p>`;

  return `
    <div style="font-family:sans-serif;max-width:520px;">
      ${updateNote ? `<p style="margin:0 0 12px;padding:10px 12px;background:#FEF3DC;border:1px solid #F0D69A;border-radius:8px;font-size:14px;">${esc(updateNote)}</p>` : ""}
      <h2 style="font-family:sans-serif;color:#0F5A8F;">${PART_LABEL[part]} shift, ${day}</h2>
      <p style="margin:0 0 12px;padding:10px 12px;border:1px solid #E0DDD6;border-radius:10px;font-size:15px;"><b>Volunteers this shift: ${b.volunteers ?? "not entered"}</b></p>
      ${meds}
      ${vet}
      ${health}
      ${checks}
      ${b.people.map(person).join("")}
      ${h3(`Tasks not completed (${b.outstanding.length})`)}
      ${outstanding}
      ${h3("Handover log")}
      ${handover}
    </div>`;
}

/** When the session is over: its rostered end, pushed back by the longest
 *  overtime anyone on it has logged. */
function sessionEndMs(date: string, sessionEnds: string, shifts: SessionShiftRow[]): number {
  const extra = Math.max(0, ...shifts.map((s) => s.extendedMinutes ?? 0));
  return sessionInstant(date, sessionEnds).getTime() + extra * 60000;
}

async function buildSession(date: string, part: Part): Promise<Built> {
  const [session, shifts, tasks, handover, health, { radiusM, lateAfterMinutes }, volunteers, doses, appts] =
    await Promise.all([
      ensureRosterSession(date, part),
      getSessionShifts(date, part),
      getSessionTasks(date, part),
      getSessionHandover(date, part),
      getSessionHealthConcerns(date, part),
      getShiftSettings(),
      getVolunteerCount(date, part),
      getDueDoses(date, part),
      getVetAppointments(date, date),
    ]);
  const endsAtMs = sessionEndMs(date, session.ends, shifts);

  // Photos on handover notes and health concerns: signed links that work for
  // 14 days (Julie, 14 Oct), so Shayna can open the email later in the week.
  const signed = await signPhotoPaths([...handover, ...health].flatMap((r) => r.photoPaths), SHIFT_EMAIL_PHOTO_DAYS * 24 * 3600);
  const withUrls = <T extends { photoPaths: string[] }>(r: T): T & { photoUrls: string[] } => ({
    ...r,
    photoUrls: r.photoPaths.map((p) => signed.get(p)).filter((u): u is string => !!u),
  });

  // Every dose due this shift, and what happened to it. A dose nobody
  // recorded is called out, not left out.
  const meds = doses.map((d) => {
    const what = `${d.medication.dogName}, ${d.medication.medicine}${d.fromMorning ? " (not done this morning)" : ""}`;
    const chart = isChartMedicine(d.medication.medicine) ? "chart checked, " : "";
    if (d.status === "none_due") return { text: `${what}: chart checked, none due today, ${d.byName ?? "someone"}${d.at ? `, ${timeLabel(d.at)}` : ""}`, problem: false };
    if (d.status === "given") return { text: `${what}: ${chart}given by ${d.byName ?? "someone"}, ${d.at ? timeLabel(d.at) : ""}`.trim(), problem: false };
    if (d.status === "not_given") {
      const why = d.reason ? DOSE_REASON_LABEL[d.reason] : "no reason";
      return { text: `${what}: NOT GIVEN (${why}${d.note ? `, ${d.note}` : ""}), ${d.byName ?? ""}`.replace(/, $/, ""), problem: d.reason !== "away" };
    }
    return { text: `${what}: NOT RECORDED`, problem: true };
  });
  const vet = appts
    .filter((a) => a.part === part)
    .map((a) =>
      [
        `${a.dogName}, ${a.time ? hhmm(a.time) : a.part} ${VET_KIND_LABEL[a.kind].toLowerCase()}`,
        a.reason ? `: ${a.reason}` : "",
        a.instructions ? `. ${a.instructions}` : "",
      ].join(""),
    );

  return {
    ...buildBlocks(date, shifts, tasks, handover.map(withUrls), health.map(withUrls), radiusM, lateAfterMinutes, endsAtMs),
    volunteers,
    meds,
    vet,
  };
}

/** The immediate email when a dose is not given (not for a dog that is
 *  away): to whoever gets health concerns (Shayna). Returns whether it went. */
export async function sendMissedDoseEmail(opts: {
  personName: string;
  date: string;
  part: Part;
  dogName: string;
  medicine: string;
  why: string;
}): Promise<boolean> {
  const recipients = await getHealthConcernRecipients();
  if (recipients.length === 0) return false;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const day = parseYmd(opts.date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
  const line = `${opts.dogName}'s ${opts.medicine} was not given on the ${PART_LABEL[opts.part].toLowerCase()} shift, ${day}. Reason: ${opts.why}. Recorded by ${opts.personName}. The next shift has been told to check with you before giving it.`;
  const result = await sendEmail({
    to: recipients,
    subject: `CAPS: medication not given (${opts.dogName})`,
    text: line,
    html: `<div style="font-family:sans-serif;max-width:520px;">
      <h2 style="color:#7E1F4A;">Medication not given: ${esc(opts.dogName)}</h2>
      <p style="font-size:14px;">${esc(line)}</p>
    </div>`,
  });
  if (!result.ok) console.error("sendMissedDoseEmail: send failed", result.error);
  return result.ok;
}

/** The immediate email when a caretaker presses "Stocks low": to whoever gets
 *  health concerns (Shayna). Returns whether it went. */
export async function sendStockLowEmail(opts: {
  personName: string;
  date: string;
  part: Part;
  what: string;
}): Promise<boolean> {
  const recipients = await getHealthConcernRecipients();
  if (recipients.length === 0) return false;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const day = parseYmd(opts.date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
  const line = `${opts.personName} reports stocks low on the ${PART_LABEL[opts.part].toLowerCase()} shift, ${day}: ${opts.what}`;
  const result = await sendEmail({
    to: recipients,
    subject: `CAPS: stocks low (${opts.what.length > 40 ? `${opts.what.slice(0, 40)}...` : opts.what})`,
    text: line,
    html: `<div style="font-family:sans-serif;max-width:520px;">
      <h2 style="color:#8A6D00;">Stocks low</h2>
      <p style="font-size:14px;">${esc(line)}</p>
    </div>`,
  });
  if (!result.ok) console.error("sendStockLowEmail: send failed", result.error);
  return result.ok;
}

/** Tells Shayna a caretaker thinks a medication course is finished, with a
 *  "Stop this medication" button (a link to a page that changes nothing until
 *  the button on it is pressed). Returns whether it went. */
export async function sendCourseFinishedEmail(opts: {
  personName: string;
  dogName: string;
  medicine: string;
  note: string;
  token: string;
}): Promise<boolean> {
  const recipients = await getHealthConcernRecipients();
  if (recipients.length === 0) return false;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const link = `${siteUrl()}/approve/medication/${opts.token}`;
  const line = `${opts.personName} says ${opts.dogName}'s ${opts.medicine} course looks finished${opts.note ? ` (${opts.note})` : ""}. It is still on the checklist, and the staff have been told to keep giving it until you stop it.`;
  const linkNote = `This link works for ${COURSE_LINK_DAYS} days. After that, stop it on the Medications page in the staff app.`;
  const result = await sendEmail({
    to: recipients,
    subject: `CAPS: medication course finished? (${opts.dogName})`,
    text: `${line}\n\nTo stop it (opening the link changes nothing until you press the button):\n${link}\n(${linkNote})`,
    html: `<div style="font-family:sans-serif;max-width:520px;">
      <h2 style="color:#7E1F4A;">Course finished? ${esc(opts.dogName)}</h2>
      <p style="font-size:14px;">${esc(line)}</p>
      <p style="margin:18px 0 8px;"><a href="${link}" style="display:inline-block;background:#1A7ABF;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none;padding:12px 20px;border-radius:8px;">Stop this medication</a></p>
      <p style="margin:0;font-size:12px;color:#6B6B68;">Opening the link changes nothing until you press the button on the page. ${esc(linkNote)}</p>
    </div>`,
  });
  if (!result.ok) console.error("sendCourseFinishedEmail: send failed", result.error);
  return result.ok;
}

/** Sends the summary for (date, part) if, and only if, the session's
 *  finish time has passed, every shift against it is closed, at least one
 *  person signed in, there are recipients configured, and it hasn't
 *  already gone out. Safe to call speculatively (after every sign-out,
 *  every auto-close, and from the scheduled checks); a no-op otherwise.
 *
 *  Waiting for the finish time means someone who ends their shift a little
 *  early doesn't send an email that leaves out a colleague still to sign
 *  in. The scheduled checks then send it shortly after the finish time. */
export async function maybeSendShiftEmail(date: string, part: Part): Promise<void> {
  const session = await ensureRosterSession(date, part);
  const shifts = await getSessionShifts(date, part);
  if (shifts.length === 0) return;
  if (Date.now() < sessionEndMs(date, session.ends, shifts)) return;
  if (await hasOpenShiftsForSession(date, part)) return;

  // The first email for a session goes once. But if the picture changed
  // after it went (a shift closed automatically was then reopened, someone
  // signed in after it, or a forgotten shift was entered afterwards), send
  // one updated email that replaces it.
  const sentAt = session.emailSentAt ? new Date(session.emailSentAt).getTime() : null;
  const changedAfterSend =
    sentAt !== null &&
    shifts.some(
      (s) =>
        (s.reopenedAt && new Date(s.reopenedAt).getTime() > sentAt) || new Date(s.createdAt).getTime() > sentAt,
    );
  if (sentAt !== null && !changedAfterSend) return;

  const built = await buildSession(date, part);
  if (built.people.every((p) => !p.startedAt)) return;

  const recipients = await getShiftEmailRecipients();
  if (recipients.length === 0) return;

  // Claim the send first, so two checks running at the same moment (an End
  // shift and the scheduled check) can't both send it. Only the one whose
  // update matches the old value goes ahead.
  const supabase = await shiftDb();
  const claim = supabase.from("roster_session").update({ email_sent_at: new Date().toISOString() }).eq("id", session.id);
  const { data: claimed } = await (session.emailSentAt
    ? claim.eq("email_sent_at", session.emailSentAt)
    : claim.is("email_sent_at", null)
  ).select("id");
  if (!claimed || claimed.length === 0) return;

  const day = parseYmd(date).toLocaleDateString("en-AU", { day: "numeric", month: "short" });
  const updateNote = changedAfterSend
    ? `UPDATED. This replaces the email sent at ${timeLabel(session.emailSentAt as string)}. Something changed after it went (a shift was reopened, someone signed in later, or a forgotten shift was entered afterwards), so this shows everything.`
    : undefined;
  const result = await sendEmail({
    to: recipients,
    subject: `${changedAfterSend ? "UPDATED: " : ""}CAPS ${PART_LABEL[part]} shift, ${day}`,
    text: textBody(date, part, built, updateNote),
    html: htmlBody(date, part, built, updateNote),
  });

  if (!result.ok) {
    console.error("maybeSendShiftEmail: send failed", result.error);
    // Give the claim back, so the next check tries again.
    await supabase.from("roster_session").update({ email_sent_at: session.emailSentAt }).eq("id", session.id);
  }
}

/** What the summary for (date, part) would say right now, built by the
 *  same code as the real email, so the on-screen preview can never drift
 *  from what actually gets sent. Sends nothing and changes nothing. */
export async function getShiftEmailPreview(date: string, part: Part): Promise<EmailPreview> {
  const [built, recipients] = await Promise.all([buildSession(date, part), getShiftEmailRecipients()]);
  return { date, part, ...built, hasRecipients: recipients.length > 0 };
}

/** The immediate email for one health concern. Returns whether it was
 *  actually sent: false when nobody is set up to receive it, or the send
 *  failed, so the screen can say so plainly instead of implying Shayna was
 *  told. */
export async function sendHealthConcernEmail(opts: {
  concernId: string;
  personName: string;
  part: Part;
  date: string;
  dogName: string | null;
  urgent: boolean;
  body: string;
  photoPaths?: string[];
}): Promise<boolean> {
  const recipients = await getHealthConcernRecipients();
  if (recipients.length === 0) return false;

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const day = parseYmd(opts.date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
  const who = opts.dogName ? ` (${opts.dogName})` : "";
  const subject = `${opts.urgent ? "URGENT " : ""}CAPS health concern${who}`;
  const intro = `${opts.personName} raised a health concern on the ${PART_LABEL[opts.part].toLowerCase()} shift, ${day}.`;

  // The link that marks it as dealt with, the same way the leave email's
  // link works. Without the token (e.g. the column is missing) the email
  // still goes, just without the link.
  const supabase = await shiftDb();
  const { data: tokenRow } = await supabase.from("health_concern").select("token").eq("id", opts.concernId).maybeSingle();
  const token = (tokenRow as { token?: string } | null)?.token;
  const link = token ? `${siteUrl()}/approve/health/${token}` : null;
  const linkNote = `This link works for ${HEALTH_LINK_DAYS} days. After that, mark it as dealt with on the Health concerns tab in the staff app.`;

  // Photos: small previews that open the full photo. The links are signed and
  // last three days, so an old forwarded email stops showing them. The page
  // behind the "Mark as dealt with" button always has fresh links.
  const photoLinks = opts.photoPaths?.length ? await signPhotoPaths(opts.photoPaths, 3 * 24 * 3600) : new Map<string, string>();
  const photoUrls = (opts.photoPaths ?? []).map((p) => photoLinks.get(p)).filter((u): u is string => !!u);
  const photosHtml = photoUrls.length
    ? `<p style="margin:12px 0 0;">${photoUrls
        .map(
          (u) =>
            `<a href="${u}" style="margin-right:6px;"><img src="${u}" alt="Photo" width="120" style="width:120px;border-radius:8px;border:1px solid #E2725B;" /></a>`,
        )
        .join("")}</p>
      <p style="margin:4px 0 0;font-size:12px;color:#6B6B68;">Tap a photo to open it. These photo links work for 3 days.</p>`
    : "";
  const photosText = photoUrls.length ? `\n\nPhotos (links work for 3 days):\n${photoUrls.join("\n")}` : "";

  const result = await sendEmail({
    to: recipients,
    subject,
    text: `${intro}\n\n${opts.urgent ? "Marked urgent.\n" : ""}${opts.dogName ? `Dog: ${opts.dogName}\n` : ""}${opts.body}${photosText}${
      link ? `\n\nOnce it has been dealt with, mark it here (opening the link changes nothing until you press the button):\n${link}\n(${linkNote})` : ""
    }`,
    html: `<div style="font-family:sans-serif;max-width:520px;">
      <h2 style="color:#9A3A26;">${opts.urgent ? "URGENT: " : ""}Health concern${esc(who)}</h2>
      <p style="font-size:14px;">${esc(intro)}</p>
      <div style="border:1px solid #E2725B;background:#FCEDE8;border-radius:10px;padding:14px;font-size:14px;">${esc(opts.body)}</div>${photosHtml}${
        link
          ? `
      <p style="margin:18px 0 8px;"><a href="${link}" style="display:inline-block;background:#1A7ABF;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none;padding:12px 20px;border-radius:8px;">Mark as dealt with</a></p>
      <p style="margin:0;font-size:12px;color:#6B6B68;">Opening the link changes nothing until you press the button on the page. ${linkNote}</p>`
          : ""
      }
    </div>`,
  });
  if (!result.ok) {
    console.error("sendHealthConcernEmail: send failed", result.error);
    return false;
  }
  await supabase.from("health_concern").update({ emailed_at: new Date().toISOString() }).eq("id", opts.concernId);
  return true;
}

/** Call this wherever the staff app loads (no scheduled job behind it
 *  yet, see docs/staff-app-plan.md). Closes any abandoned shift and
 *  sends the summary email for any session that completes as a result.
 *  Best-effort: never throws, so a page render never breaks over it. */
export async function checkAutoCloseAndSendEmails(): Promise<void> {
  try {
    const closedSessions = await autocloseStaleShifts();
    for (const { date, part } of closedSessions) {
      await maybeSendShiftEmail(date, part);
    }
  } catch (e) {
    console.error("checkAutoCloseAndSendEmails failed", e);
  }
}

/** How long after a rostered session starts, with nobody signed in at all,
 *  before Renee and Shayna are told. */
const NOBODY_SIGNED_IN_AFTER_MINUTES = 30;

/** Emails the shift recipients about any rostered session today that
 *  nobody has signed in to, 30 minutes after it started. Once per session.
 *  Someone may well be working and just not using the app (as happened with
 *  a stand-in who didn't know it), so the wording asks them to check rather
 *  than saying nobody turned up. */
export async function sendNobodySignedInAlerts(): Promise<void> {
  const recipients = await getShiftEmailRecipients();
  if (recipients.length === 0) return;
  const sessions = await getUnattendedSessions(NOBODY_SIGNED_IN_AFTER_MINUTES);
  if (sessions.length === 0) return;

  const supabase = await shiftDb();
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  for (const s of sessions) {
    // Claim it first so two checks at once can't both send it.
    const { data: claimed } = await supabase
      .from("roster_session")
      .update({ no_show_alert_sent_at: new Date().toISOString() })
      .eq("id", s.sessionId)
      .is("no_show_alert_sent_at", null)
      .select("id");
    if (!claimed || claimed.length === 0) continue;

    const day = parseYmd(s.date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
    const who = s.rostered.join(" and ");
    const intro = `Nobody has signed in to the ${PART_LABEL[s.part].toLowerCase()} shift (${hhmm(s.starts)} to ${hhmm(s.ends)}), ${day}.`;
    const detail = `Rostered: ${who}. It is now ${NOBODY_SIGNED_IN_AFTER_MINUTES} minutes past the start. Someone may be working without using the app, so please check.`;
    const result = await sendEmail({
      to: recipients,
      subject: `CAPS: nobody signed in for the ${PART_LABEL[s.part].toLowerCase()} shift, ${parseYmd(s.date).toLocaleDateString("en-AU", { day: "numeric", month: "short" })}`,
      text: `${intro}\n\n${detail}`,
      html: `<div style="font-family:sans-serif;max-width:520px;">
        <h2 style="color:#8A5A00;">Nobody signed in</h2>
        <p style="font-size:14px;">${esc(intro)}</p>
        <p style="font-size:14px;">${esc(detail)}</p>
      </div>`,
    });
    if (!result.ok) {
      console.error("sendNobodySignedInAlerts: send failed", result.error);
      await supabase.from("roster_session").update({ no_show_alert_sent_at: null }).eq("id", s.sessionId);
    }
  }
}

/** Everything the scheduled checks do, every 15 minutes, whether or not
 *  anyone has the app open: close abandoned shifts, send any shift email
 *  that is now due (today's and yesterday's sessions), and warn about a
 *  rostered session nobody has signed in to. Must run inside runAsService
 *  (no one is logged in). Each step is best-effort so one failure never
 *  stops the others. */
export async function runScheduledShiftChecks(): Promise<void> {
  await checkAutoCloseAndSendEmails();
  const today = shelterToday();
  for (const date of [shiftDay(today, -1), today]) {
    for (const part of ["morning", "afternoon"] as Part[]) {
      await maybeSendShiftEmail(date, part).catch((e) => console.error("scheduled: shift email failed", date, part, e));
    }
  }
  await sendNobodySignedInAlerts().catch((e) => console.error("scheduled: nobody-signed-in alert failed", e));
}
