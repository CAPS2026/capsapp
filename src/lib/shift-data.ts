import { shiftDb } from "@/lib/shift-db";
import { signPhotoPaths } from "@/lib/shift-photos";
import { healthWatchState, healthWatchTitle, nextSession, type HealthWatchState } from "@/lib/health-watch";
import {
  hhmm,
  initials,
  nameInitials,
  parseYmd,
  partForTime,
  sessionInstant,
  shelterToday,
  shiftDay,
  withGuestName,
  CATEGORY_ORDER,
  type OpenShift,
  type Part,
  type ShiftPerson,
  type ShiftTaskRow,
  type TaskCategory,
  type TaskStatus,
} from "@/lib/shift";

/** People who can appear on the shift picker and the roster editor:
 *  actual caretakers, the "staff" role specifically. Committee and admin
 *  give app access but aren't caretakers, and don't work shifts, so they
 *  don't belong on either screen (Julie flagged herself and Paul showing
 *  up here despite neither of them being rostered caretakers). */
export async function getRosterablePeople(): Promise<{ id: string; name: string }[]> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("person_roles")
    .select("person:people!person_roles_person_id_fkey(id, first_name, surname)")
    .eq("role", "staff")
    .eq("status", "active");
  if (error) console.error("getRosterablePeople failed", error);

  const seen = new Set<string>();
  const out: { id: string; name: string }[] = [];
  for (const r of (data ?? []) as unknown as Array<{
    person: { id: string; first_name: string; surname: string } | null;
  }>) {
    if (!r.person || seen.has(r.person.id)) continue;
    seen.add(r.person.id);
    out.push({ id: r.person.id, name: `${r.person.first_name} ${r.person.surname}`.trim() });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The people row behind the Guest tile (org_settings.staff_guest_person_id),
 *  or null if none is set up. Someone covering a one-off shift taps Guest
 *  and types their name; see pickPerson. */
export async function getGuestPersonId(): Promise<string | null> {
  const supabase = await shiftDb();
  const { data } = await supabase.from("org_settings").select("staff_guest_person_id").maybeSingle();
  return (data?.staff_guest_person_id as string | null | undefined) ?? null;
}

/** The caretakers without the Guest tile: for leave requests and "Forgot
 *  to sign in?", which only make sense for someone with their own name. */
export async function getRegularPeople(): Promise<{ id: string; name: string }[]> {
  const [people, guestId] = await Promise.all([getRosterablePeople(), getGuestPersonId()]);
  return people.filter((p) => p.id !== guestId);
}

/** Everyone who could sign in today, each annotated with their rostered
 *  part for `date` (or null if not rostered at all). Rostered people
 *  first, then everyone else, the picker shows both, dimming the rest. */
export async function getTodayShiftPeople(date: string): Promise<ShiftPerson[]> {
  const supabase = await shiftDb();
  const people = await getRosterablePeople();

  const { data: sessions, error } = await supabase
    .from("roster_session")
    .select("part, starts, ends, roster_assignment(person_id)")
    .eq("date", date);
  if (error) console.error("getTodayShiftPeople: roster read failed", error);

  // Everyone's rostered sessions today (someone can be down for both).
  const byPerson = new Map<string, Array<{ part: Part; starts: string; ends: string }>>();
  for (const s of (sessions ?? []) as unknown as Array<{
    part: Part;
    starts: string;
    ends: string;
    roster_assignment: { person_id: string }[] | null;
  }>) {
    for (const a of s.roster_assignment ?? []) {
      const list = byPerson.get(a.person_id) ?? [];
      list.push({ part: s.part, starts: String(s.starts).slice(0, 5), ends: String(s.ends).slice(0, 5) });
      byPerson.set(a.person_id, list);
    }
  }

  // Someone rostered for both parts signs in against whichever one it is
  // right now, not whichever row happened to come back first.
  const nowPart = partForTime();
  return people
    .map((p): ShiftPerson => {
      const mine = byPerson.get(p.id) ?? [];
      const pick = mine.find((m) => m.part === nowPart) ?? mine[0] ?? null;
      return {
        id: p.id,
        name: p.name,
        part: pick?.part ?? null,
        starts: pick?.starts ?? null,
        ends: pick?.ends ?? null,
        sessions: mine,
      };
    })
    .sort((a, b) => {
      if (!!a.part !== !!b.part) return a.part ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

type GeofenceSettings = {
  shelterLat: number | null;
  shelterLng: number | null;
  radiusM: number;
  lateAfterMinutes: number;
  autocloseGraceMinutes: number;
};

export async function getShiftSettings(): Promise<GeofenceSettings> {
  const supabase = await shiftDb();
  const { data } = await supabase
    .from("org_settings")
    .select(
      "shelter_lat, shelter_lng, shift_geofence_radius_m, staff_late_after_minutes, staff_autoclose_grace_minutes",
    )
    .maybeSingle();
  return {
    shelterLat: data?.shelter_lat ?? null,
    shelterLng: data?.shelter_lng ?? null,
    radiusM: data?.shift_geofence_radius_m ?? 150,
    lateAfterMinutes: data?.staff_late_after_minutes ?? 10,
    autocloseGraceMinutes: data?.staff_autoclose_grace_minutes ?? 60,
  };
}

export type RosterSessionRow = {
  id: string;
  starts: string; // "HH:MM"
  ends: string;
  emailSentAt: string | null;
};

const DEFAULT_TIMES: Record<Part, { starts: string; ends: string }> = {
  morning: { starts: "06:00", ends: "09:00" },
  afternoon: { starts: "15:00", ends: "18:00" },
};

/** The usual times for a session on `date`, from org_settings. Morning
 *  times depend on the day of the week (roster_morning_by_weekday, keyed by
 *  getDay: Sunday = 0), e.g. 6 to 9 Mon to Wed, 7 to 10 Thu and Fri, 8 to 11
 *  at weekends; afternoons are the same every day. */
export async function defaultSessionTimes(date: string, part: Part): Promise<{ starts: string; ends: string }> {
  const supabase = await shiftDb();
  const { data: settings } = await supabase
    .from("org_settings")
    .select("roster_morning_start, roster_morning_end, roster_afternoon_start, roster_afternoon_end, roster_morning_by_weekday")
    .maybeSingle();
  if (part === "morning") {
    const byDay = settings?.roster_morning_by_weekday as Record<string, [string, string]> | null | undefined;
    const today = byDay?.[String(parseYmd(date).getDay())];
    if (today && today[0] && today[1]) return { starts: today[0].slice(0, 5), ends: today[1].slice(0, 5) };
    return {
      starts: settings?.roster_morning_start?.slice(0, 5) ?? DEFAULT_TIMES.morning.starts,
      ends: settings?.roster_morning_end?.slice(0, 5) ?? DEFAULT_TIMES.morning.ends,
    };
  }
  return {
    starts: settings?.roster_afternoon_start?.slice(0, 5) ?? DEFAULT_TIMES.afternoon.starts,
    ends: settings?.roster_afternoon_end?.slice(0, 5) ?? DEFAULT_TIMES.afternoon.ends,
  };
}

/** The roster session for (date, part), creating it from the org's
 *  default times if it doesn't exist yet, so there's always a stable
 *  row to read start/end times from and to mark the summary email sent
 *  against, even for a day nobody's got around to rostering. Mirrors the
 *  old Staff tab's `ensureSession` (src/lib/actions/staff.ts). */
export async function ensureRosterSession(date: string, part: Part): Promise<RosterSessionRow> {
  const supabase = await shiftDb();

  const { data: found } = await supabase
    .from("roster_session")
    .select("id, starts, ends, email_sent_at")
    .eq("date", date)
    .eq("part", part)
    .maybeSingle();
  if (found) {
    return {
      id: found.id,
      starts: String(found.starts).slice(0, 5),
      ends: String(found.ends).slice(0, 5),
      emailSentAt: found.email_sent_at,
    };
  }

  const { starts, ends } = await defaultSessionTimes(date, part);

  const { data: created, error } = await supabase
    .from("roster_session")
    .insert({ date, part, starts, ends })
    .select("id, starts, ends, email_sent_at")
    .single();
  if (error) {
    // Someone else created it in the gap, read it back.
    const { data: retry } = await supabase
      .from("roster_session")
      .select("id, starts, ends, email_sent_at")
      .eq("date", date)
      .eq("part", part)
      .single();
    return {
      id: retry!.id,
      starts: String(retry!.starts).slice(0, 5),
      ends: String(retry!.ends).slice(0, 5),
      emailSentAt: retry!.email_sent_at,
    };
  }
  return { id: created.id, starts, ends, emailSentAt: null };
}

/** The person's currently open (not signed out) shift, if any, today. */
export async function getOpenShift(personId: string): Promise<OpenShift | null> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("shift_log")
    .select("id, person_id, date, part, signed_in_at, late_minutes, late_reason, roster_session_id, signed_in_distance_m, extended_minutes, reopened_at, guest_name")
    .eq("person_id", personId)
    .is("signed_out_at", null)
    .maybeSingle();
  if (error) console.error("getOpenShift failed", error);
  if (!data) return null;

  // "Rostered" means actually assigned to this session. (Every shift gets
  // a roster_session row, someone covering included, so the presence of
  // a session id says nothing about it.)
  let rostered = false;
  if (data.roster_session_id) {
    const { data: assignment } = await supabase
      .from("roster_assignment")
      .select("id")
      .eq("session_id", data.roster_session_id)
      .eq("person_id", personId)
      .maybeSingle();
    rostered = assignment !== null;
  }

  return {
    id: data.id,
    personId: data.person_id,
    date: data.date,
    part: data.part,
    startedAt: data.signed_in_at,
    lateMinutes: data.late_minutes,
    lateReason: data.late_reason,
    rostered,
    distanceM: data.signed_in_distance_m != null ? Number(data.signed_in_distance_m) : null,
    extendedMinutes: data.extended_minutes,
    reopenedAt: data.reopened_at,
    guestName: data.guest_name ?? null,
  };
}

/** Bumps the person's open shift's activity clock, called on every
 *  checklist action so a busy shift never looks abandoned. Returns the
 *  shift's lateness fields from the same round trip (the update already
 *  touches that row), so callers can check "has this late person given
 *  their reason yet" without a second query. Null if they don't have an
 *  open shift (shouldn't normally happen). */
export async function touchShiftActivity(
  personId: string,
): Promise<{ lateMinutes: number | null; lateReason: string | null } | null> {
  const supabase = await shiftDb();
  const { data } = await supabase
    .from("shift_log")
    .update({ last_activity_at: new Date().toISOString() })
    .eq("person_id", personId)
    .is("signed_out_at", null)
    .select("late_minutes, late_reason")
    .maybeSingle();
  return data ? { lateMinutes: data.late_minutes, lateReason: data.late_reason } : null;
}

/** Closes any shift that's both past its rostered end time and silent
 *  (no activity) for org_settings.staff_autoclose_grace_minutes: an
 *  abandoned shift, not a busy one running long. Call opportunistically
 *  wherever the app loads; there's no scheduled job behind this yet, so
 *  a shift only actually closes the next time someone opens the app
 *  after it's gone stale. Returns the (date, part) pairs it closed, so
 *  the caller can check whether that completes a session's email. */
export async function autocloseStaleShifts(): Promise<Array<{ date: string; part: Part }>> {
  const supabase = await shiftDb();
  const { autocloseGraceMinutes } = await getShiftSettings();

  const { data: open, error } = await supabase
    .from("shift_log")
    .select("id, date, part, last_activity_at, signed_in_at, extended_minutes, reopened_at")
    .is("signed_out_at", null);
  if (error) {
    console.error("autocloseStaleShifts: read failed", error);
    return [];
  }
  if (!open || open.length === 0) return [];

  const now = new Date();
  const closed: Array<{ date: string; part: Part }> = [];

  for (const s of open as Array<{
    id: string;
    date: string;
    part: Part;
    last_activity_at: string;
    signed_in_at: string;
    extended_minutes: number | null;
    reopened_at: string | null;
  }>) {
    const session = await ensureRosterSession(s.date, s.part);
    // Compare real instants, not clock times: a shift from yesterday is
    // over whatever time it is now. (This used to compare time-of-day
    // only, so an abandoned shift from the previous day stayed "open"
    // until today's clock passed the same end time.) The end is the
    // rostered end plus any overtime the person logged with "Extend shift".
    const endAt = new Date(sessionInstant(s.date, session.ends).getTime() + (s.extended_minutes ?? 0) * 60000);
    const pastEnd = now.getTime() > endAt.getTime();
    if (!pastEnd) continue;

    const idleMinutes = (now.getTime() - new Date(s.last_activity_at).getTime()) / 60000;
    if (idleMinutes < autocloseGraceMinutes) continue;

    // The recorded sign-out is the shift's end (never the moment the app
    // happened to notice, which could be the next day), and never before
    // they signed in. A shift that was reopened after an earlier automatic
    // close is different: we know they carried on working past the end, so
    // recording the rostered end would understate it. Use their last
    // activity (their last tick or action) if that is later.
    const floor = Math.max(endAt.getTime(), new Date(s.signed_in_at).getTime());
    const signedOut = new Date(
      s.reopened_at ? Math.max(floor, new Date(s.last_activity_at).getTime()) : floor,
    );
    const { error: closeErr } = await supabase
      .from("shift_log")
      .update({ signed_out_at: signedOut.toISOString(), auto_closed: true })
      .eq("id", s.id);
    if (closeErr) console.error("autocloseStaleShifts: close failed", closeErr);
    else closed.push({ date: s.date, part: s.part });
  }
  return closed;
}

/** Which part to sign someone into: their roster slot today if they have
 *  one, otherwise a guess from the time of day. */
export function resolvePart(rostered: Part | null): Part {
  return rostered ?? partForTime();
}

// ---------------------------------------------------------------------------
// Checklist
// ---------------------------------------------------------------------------

type TemplateForGen = {
  id: string;
  title: string;
  part: Part;
  category: TaskCategory | null;
  repeat: "daily" | "every_second_day" | "weekly" | "monthly";
  weekdays: number[] | null;
  day_of_month: number | null;
  sort_order: number;
  skippable: boolean;
  required: boolean;
  carry_over: boolean;
  /** First day this task appears (a new checklist switches over on a date). */
  active_from: string | null;
};

/** `date` is the shelter-local calendar day ("YYYY-MM-DD"). It is read as
 *  that day, not from the server clock: the server runs in UTC, which is
 *  still "yesterday" for the first ten hours of every Brisbane day, so
 *  weekly and monthly tasks used to land on the wrong day. */
function templateMatchesDate(t: TemplateForGen, ymdDate: string): boolean {
  if (t.active_from && ymdDate < t.active_from) return false;
  const date = parseYmd(ymdDate);
  if (t.repeat === "daily") return true;
  // Every second day, counted from the day it starts (active_from is a task
  // day): Tue 17 Nov, Thu 19 Nov, Sat 21 Nov and so on.
  if (t.repeat === "every_second_day") {
    if (!t.active_from) return false;
    const s = parseYmd(t.active_from);
    const days = Math.round(
      (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(s.getFullYear(), s.getMonth(), s.getDate())) / 86400000,
    );
    return days % 2 === 0;
  }
  if (t.repeat === "weekly") return (t.weekdays ?? []).includes(date.getDay());
  if (t.repeat === "monthly" && t.day_of_month) {
    const dom = date.getDate();
    if (dom === t.day_of_month) return true;
    const lastDom = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    return t.day_of_month > lastDom && dom === lastDom;
  }
  return false;
}

type InstanceRow = {
  id: string;
  template_id: string | null;
  date: string;
  part: Part;
  category: TaskCategory | null;
  title: string;
  status: TaskStatus;
  note: string | null;
  is_extra: boolean;
  skippable: boolean;
  required: boolean;
  carry_over: boolean;
  missed: boolean;
  actioned_at: string | null;
  actioned_by: { first_name: string; surname: string } | null;
  claimed_by: { id: string; first_name: string; surname: string } | null;
  vet_appointment_id: string | null;
  vet_task_kind: string | null;
  health_concern_id: string | null;
};

const INSTANCE_SELECT =
  "id, template_id, date, part, category, title, status, note, is_extra, skippable, required, carry_over, missed, actioned_at, vet_appointment_id, vet_task_kind, health_concern_id, " +
  "actioned_by:people!task_instance_actioned_by_fkey(first_name, surname), " +
  "claimed_by:people!task_instance_claimed_by_fkey(id, first_name, surname)";

function toRow(r: InstanceRow, carriedOver: boolean): ShiftTaskRow {
  return {
    id: r.id,
    templateId: r.template_id,
    date: r.date,
    part: r.part,
    category: r.category,
    title: r.title,
    status: r.status,
    note: r.note,
    isExtra: r.is_extra,
    skippable: r.skippable,
    required: r.required,
    missed: r.missed,
    claimedById: r.claimed_by?.id ?? null,
    claimedByName: r.claimed_by ? `${r.claimed_by.first_name} ${r.claimed_by.surname}`.trim() : null,
    actionedByName: r.actioned_by ? `${r.actioned_by.first_name} ${r.actioned_by.surname}`.trim() : null,
    actionedByInitials: r.actioned_by ? initials(r.actioned_by.first_name, r.actioned_by.surname) : null,
    actionedAt: r.actioned_at,
    carriedOver,
    isVet: r.vet_appointment_id !== null,
    isHealth: r.health_concern_id !== null,
  };
}

const VET_KIND_LABEL: Record<string, string> = { admit: "admit", discharge: "discharge", consult: "consult", other: "appointment" };

/** The checklist tasks one vet appointment makes: its special instructions
 *  (if any), and the trip itself. Both in the Opening section, must be done. */
function vetTasksFor(a: {
  dog_name: string;
  time: string | null;
  part: Part;
  kind: string;
  instructions: string | null;
}): { kind: string; title: string; sort: number }[] {
  const when = a.time ? hhmm(a.time) : a.part;
  const out: { kind: string; title: string; sort: number }[] = [];
  if (a.instructions?.trim()) out.push({ kind: "instructions", title: `${a.dog_name}: ${a.instructions.trim()}`, sort: 90 });
  out.push({
    kind: "trip",
    title:
      a.kind === "discharge"
        ? `Collect ${a.dog_name} from the vet (${when})`
        : `Take ${a.dog_name} to the vet (${when} ${VET_KIND_LABEL[a.kind] ?? "appointment"})`,
    sort: 91,
  });
  return out;
}

/** Makes today's vet tasks match today's appointments. True if anything
 *  changed (so the caller reads today's tasks again). */
async function ensureVetTasks(date: string, today: InstanceRow[]): Promise<boolean> {
  const supabase = await shiftDb();
  const { data: appts, error } = await supabase
    .from("vet_appointment")
    .select("id, dog_name, time, part, kind, instructions")
    .eq("date", date);
  if (error || !appts || appts.length === 0) return false;

  const existing = new Map(
    today.filter((r) => r.vet_appointment_id).map((r) => [`${r.vet_appointment_id}:${r.vet_task_kind}`, r]),
  );
  let changed = false;
  for (const a of appts as Array<{ id: string; dog_name: string; time: string | null; part: Part; kind: string; instructions: string | null }>) {
    for (const t of vetTasksFor(a)) {
      const have = existing.get(`${a.id}:${t.kind}`);
      if (!have) {
        const { error: insErr } = await supabase.from("task_instance").insert({
          date,
          part: a.part,
          category: "opening",
          title: t.title,
          sort_order: t.sort,
          skippable: false,
          vet_appointment_id: a.id,
          vet_task_kind: t.kind,
        });
        if (insErr && insErr.code !== "23505") console.error("ensureVetTasks: insert failed", insErr);
        changed = true;
      } else if (have.status === "open" && (have.title !== t.title || have.part !== a.part)) {
        await supabase.from("task_instance").update({ title: t.title, part: a.part }).eq("id", have.id);
        changed = true;
      }
    }
  }
  return changed;
}

/** A health concern makes one "Keep an eye on <dog>" task, at the top of the
 *  NEXT shift's checklist ("Do this first!"), whether or not it has been
 *  dealt with by then. Made on the day (and kept to one per concern) for
 *  today's two shifts: the morning picks up yesterday afternoon's concerns,
 *  the afternoon picks up this morning's. True if anything was made (so the
 *  caller reads today's tasks again). */
async function ensureHealthWatchTasks(date: string, today: InstanceRow[]): Promise<boolean> {
  const supabase = await shiftDb();
  const yesterday = shiftDay(date, -1);
  const { data, error } = await supabase
    .from("health_concern")
    .select("id, dog_name, body, date, part")
    .or(`and(date.eq.${yesterday},part.eq.afternoon),and(date.eq.${date},part.eq.morning)`);
  if (error || !data || data.length === 0) return false;

  const have = new Set(today.map((r) => r.health_concern_id).filter((id): id is string => id !== null));
  let changed = false;
  for (const c of data as Array<{ id: string; dog_name: string | null; body: string; date: string; part: Part }>) {
    if (have.has(c.id)) continue;
    const next = nextSession(c.date, c.part);
    if (next.date !== date) continue;
    const { error: insErr } = await supabase.from("task_instance").insert({
      date,
      part: next.part,
      category: "do_first",
      title: healthWatchTitle(c.dog_name, c.body),
      sort_order: 0,
      skippable: false,
      required: false,
      carry_over: false,
      health_concern_id: c.id,
    });
    if (insErr && insErr.code !== "23505") console.error("ensureHealthWatchTasks: insert failed", insErr);
    changed = true;
  }
  return changed;
}

/** The first day the staff app is really in use (org_settings.staff_go_live_date),
 *  or null if none is set. Tasks dated before it are never carried over, so
 *  the first real morning shift starts with nothing left over from testing. */
export async function getGoLiveDate(): Promise<string | null> {
  const supabase = await shiftDb();
  const { data } = await supabase.from("org_settings").select("staff_go_live_date").maybeSingle();
  return data?.staff_go_live_date ?? null;
}

/** PostgREST filter for tasks carried into `part` of `date`: earlier than
 *  this session, and either still open or ticked since this session began
 *  (midnight for the morning, noon for the afternoon, Brisbane time). */
function carriedFilter(date: string, part: Part): string {
  const since = sessionInstant(date, part === "morning" ? "00:00" : "12:00").toISOString();
  const groups = [`and(status.eq.open,date.lt.${date})`, `and(actioned_at.gte.${since},date.lt.${date})`];
  if (part === "afternoon") {
    groups.push(`and(status.eq.open,date.eq.${date},part.eq.morning)`);
    groups.push(`and(actioned_at.gte.${since},date.eq.${date},part.eq.morning)`);
  }
  return groups.join(",");
}

/** Whether a task left undone goes on to the next shift. Every required
 *  task does, except the ones that only matter at their own time of day
 *  (lights, gates, sprinklers, dogs in and out, bins, handover notes): the
 *  flag is copied from the template when the day's tasks are made. */
function carriesOver(r: InstanceRow): boolean {
  return r.carry_over;
}

/** The checklist for one session (morning or afternoon) of today, grouped
 *  by category, plus anything still open from before it ("carried over":
 *  earlier days, and for the afternoon, the morning's leftovers) and that
 *  session's extras kept separate. The two sessions never share a list:
 *  the morning feed belongs to the morning shift only, the dinner to the
 *  afternoon only. Only supports "today" for now (shelterToday()). */
export async function getShiftChecklist(part: Part): Promise<{
  byCategory: Record<TaskCategory, ShiftTaskRow[]>;
  carriedOver: ShiftTaskRow[];
  extras: ShiftTaskRow[];
}> {
  const supabase = await shiftDb();
  const date = shelterToday();

  // Today's rows for BOTH parts are still created together on the first
  // visit of the day; only what is shown is limited to this part.
  const readToday = () =>
    supabase
      .from("task_instance")
      .select(INSTANCE_SELECT)
      .eq("date", date)
      .order("category")
      .order("sort_order")
      .order("created_at");

  // Everything needed to draw the page, fetched together in one round
  // trip. This runs on every tick, so it used to do five queries in a row
  // (templates, "do today's tasks exist yet", insert, today, carried);
  // the normal case is that today's tasks already exist, and that is now
  // a single trip.
  const [goLive, templatesRes, todayRes, openRes] = await Promise.all([
    getGoLiveDate(),
    supabase
      .from("task_template")
      .select("id, title, part, category, repeat, weekdays, day_of_month, sort_order, skippable, required, carry_over, active_from")
      .eq("active", true),
    readToday(),
    // From before this session: still open, or ticked during this session
    // (so a carried-over task stays on screen, struck through, once ticked
    // instead of vanishing and reshuffling the list). The afternoon also
    // picks up whatever the morning left undone today; the morning never
    // sees the afternoon's tasks.
    supabase
      .from("task_instance")
      .select(INSTANCE_SELECT)
      .or(carriedFilter(date, part))
      .order("date")
      .order("category")
      .order("sort_order"),
  ]);
  if (todayRes.error) console.error("getShiftChecklist: today read failed", todayRes.error);
  if (openRes.error) console.error("getShiftChecklist: carried read failed", openRes.error);

  let todayRows = todayRes.data;
  const openRows = openRes.data;

  // Create any of today's tasks that don't exist yet (first visit of the
  // day, or a template added since), then read today again to include them.
  const dueTemplates = ((templatesRes.data ?? []) as TemplateForGen[]).filter((t) =>
    templateMatchesDate(t, date),
  );
  const haveIds = new Set(
    ((todayRows ?? []) as unknown as InstanceRow[]).map((r) => r.template_id).filter((id): id is string => id !== null),
  );
  const toCreate = dueTemplates.filter((t) => !haveIds.has(t.id));
  if (toCreate.length) {
    const { error: insErr } = await supabase.from("task_instance").insert(
      toCreate.map((t) => ({
        template_id: t.id,
        date,
        part: t.part,
        category: t.category,
        title: t.title,
        sort_order: t.sort_order,
        skippable: t.skippable,
        required: t.required,
        carry_over: t.carry_over,
      })),
    );
    if (insErr && insErr.code !== "23505") console.error("shift checklist materialise failed", insErr);
    const again = await readToday();
    if (again.error) console.error("getShiftChecklist: today re-read failed", again.error);
    else todayRows = again.data;
  }

  // Tasks made from today's vet appointments ("Zeke: NO BREAKFAST", "Take
  // Zeke to the vet (8:00 admit)"). Created on the day, kept in step if the
  // appointment is edited, removed with it if it is deleted.
  if (await ensureVetTasks(date, (todayRows ?? []) as unknown as InstanceRow[])) {
    const again = await readToday();
    if (!again.error) todayRows = again.data;
  }

  // "Keep an eye on <dog>" tasks for the shift after a health concern.
  if (await ensureHealthWatchTasks(date, (todayRows ?? []) as unknown as InstanceRow[])) {
    const again = await readToday();
    if (!again.error) todayRows = again.data;
  }

  // The old Staff tab (the dog app's own page, which shares this table) can
  // create today's task rows WITHOUT a section. Those rows used to be
  // invisible here and were never re-created, so the checklist showed empty
  // ("Nothing in this section"). Fill the section and skippable flag in from
  // the task template instead, so the checklist is right whichever screen
  // created the rows.
  const templateById = new Map(((templatesRes.data ?? []) as TemplateForGen[]).map((t) => [t.id, t]));
  const heal = (r: InstanceRow): InstanceRow => {
    const t = r.template_id ? templateById.get(r.template_id) : undefined;
    return t && !r.category && !r.is_extra ? { ...r, category: t.category, skippable: t.skippable, required: t.required, carry_over: t.carry_over } : r;
  };

  const byCategory = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, [] as ShiftTaskRow[]])) as Record<
    TaskCategory,
    ShiftTaskRow[]
  >;
  const extras: ShiftTaskRow[] = [];

  for (const raw of (todayRows ?? []) as unknown as InstanceRow[]) {
    const r = heal(raw);
    if (r.part !== part) continue;
    const row = toRow(r, false);
    if (row.isExtra) extras.push(row);
    else if (row.category) byCategory[row.category].push(row);
  }

  // Nothing from before go-live is ever carried over (see getGoLiveDate),
  // and nothing from a task that has since been taken off the checklist
  // (so the day a new checklist starts isn't full of the old one's tasks).
  const carriedOver = ((openRows ?? []) as unknown as InstanceRow[])
    .filter((r) => !goLive || r.date >= goLive)
    .filter((r) => !r.template_id || templateById.has(r.template_id))
    .map(heal)
    .filter(carriesOver)
    .map((r) => toRow(r, true));

  return { byCategory, carriedOver, extras };
}

// ---------------------------------------------------------------------------
// Handover
// ---------------------------------------------------------------------------

export type HandoverNoteRow = {
  id: string;
  personName: string;
  date: string;
  part: Part;
  body: string;
  createdAt: string;
  /** Written by the app (a medication not given), not typed by a person. */
  isAuto: boolean;
  /** When it was ticked off, and by whom; null while still to do. */
  doneAt: string | null;
  doneByName: string | null;
  /** Short-lived links to the photos on it (see lib/shift-photos.ts). */
  photoUrls: string[];
};

/** Handover notes: every one still to do (newest first), then the most
 *  recent ones already ticked off. */
export async function getHandoverNotes(limit = 30): Promise<HandoverNoteRow[]> {
  const supabase = await shiftDb();
  const cols = "id, date, part, body, created_at, is_auto, done_at, done_by_name, photo_paths, person:people!handover_note_person_id_fkey(first_name, surname), shift:shift_log!handover_note_shift_log_id_fkey(guest_name)";
  const [open, done] = await Promise.all([
    supabase.from("handover_note").select(cols).is("done_at", null).order("created_at", { ascending: false }),
    supabase.from("handover_note").select(cols).not("done_at", "is", null).order("created_at", { ascending: false }).limit(limit),
  ]);
  if (open.error) console.error("getHandoverNotes failed", open.error);

  const rows = [...(open.data ?? []), ...(done.data ?? [])] as unknown as Array<{
    id: string;
    date: string;
    part: Part;
    body: string;
    created_at: string;
    is_auto: boolean;
    done_at: string | null;
    done_by_name: string | null;
    photo_paths: string[] | null;
    person: { first_name: string; surname: string } | null;
    shift: { guest_name: string | null } | null;
  }>;
  const signed = await signPhotoPaths(rows.flatMap((r) => r.photo_paths ?? []), 3600);
  return rows.map((r) => ({
    id: r.id,
    personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.shift?.guest_name),
    date: r.date,
    part: r.part,
    body: r.body,
    createdAt: r.created_at,
    isAuto: r.is_auto,
    doneAt: r.done_at,
    doneByName: r.done_by_name,
    photoUrls: (r.photo_paths ?? []).map((p) => signed.get(p)).filter((u): u is string => !!u),
  }));
}

// ---------------------------------------------------------------------------
// Roster (the month view and day detail below are read-only; editing
// lives in src/app/shift/roster/edit, admin only, see roster-edit-form.tsx)
// ---------------------------------------------------------------------------

export type RosterCell = { am: string[]; pm: string[] };


/** Every rostered day in `year`-`month` (1-12), keyed by "YYYY-MM-DD". A
 *  day with nothing rostered simply won't have a key. Each person is shown
 *  by first and last initial ("AB", "TF") so a month grid stays legible. */
export async function getMonthRoster(year: number, month: number): Promise<Record<string, RosterCell>> {
  const supabase = await shiftDb();
  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const to = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

  const { data, error } = await supabase
    .from("roster_session")
    .select("date, part, roster_assignment(person:people(first_name, surname))")
    .gte("date", from)
    .lte("date", to);
  if (error) console.error("getMonthRoster failed", error);

  const grid: Record<string, RosterCell> = {};
  for (const s of (data ?? []) as unknown as Array<{
    date: string;
    part: Part;
    roster_assignment: { person: { first_name: string; surname: string } | null }[] | null;
  }>) {
    const names = (s.roster_assignment ?? [])
      .map((a) => (a.person ? nameInitials(`${a.person.first_name} ${a.person.surname}`) : null))
      .filter((n): n is string => n !== null);
    if (names.length === 0) continue;
    const cell = (grid[s.date] ??= { am: [], pm: [] });
    if (s.part === "morning") cell.am = names;
    else cell.pm = names;
  }
  return grid;
}

export type RosterAttendee = { id: string; first: string; full: string };
export type RosterDaySession = {
  part: Part;
  starts: string;
  ends: string;
  /** Full names, in roster order. */
  people: string[];
  /** Same people with ids and first names, for avatars and short labels. */
  attendees: RosterAttendee[];
};

/** One day's roster in full (both sessions) for the day-detail card
 *  under the month grid and the sidebar's "Today's roster". */
export async function getRosterDayDetail(date: string): Promise<RosterDaySession[]> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("roster_session")
    .select("part, starts, ends, roster_assignment(person:people(id, first_name, surname))")
    .eq("date", date);
  if (error) console.error("getRosterDayDetail failed", error);

  const byPart = new Map<Part, RosterDaySession>();
  for (const s of (data ?? []) as unknown as Array<{
    part: Part;
    starts: string;
    ends: string;
    roster_assignment: { person: { id: string; first_name: string; surname: string } | null }[] | null;
  }>) {
    const attendees: RosterAttendee[] = (s.roster_assignment ?? [])
      .map((a) =>
        a.person
          ? { id: a.person.id, first: a.person.first_name, full: `${a.person.first_name} ${a.person.surname}`.trim() }
          : null,
      )
      .filter((n): n is RosterAttendee => n !== null);
    byPart.set(s.part, {
      part: s.part,
      starts: String(s.starts).slice(0, 5),
      ends: String(s.ends).slice(0, 5),
      people: attendees.map((a) => a.full),
      attendees,
    });
  }
  return Promise.all(
    (["morning", "afternoon"] as Part[]).map(
      async (part) => byPart.get(part) ?? { part, ...(await defaultSessionTimes(date, part)), people: [], attendees: [] },
    ),
  );
}

export type RosterEditRow = { date: string; morningPersonIds: string[]; afternoonPersonIds: string[] };

/** `days` dates starting at `startDate`, each with whoever's currently
 *  rostered, one or two people per session (both caretakers on at once
 *  happens a lot when all three are around and nobody's on leave).
 *  Empty array where nobody is. */
export async function getRosterEditRange(startDate: string, days: number): Promise<RosterEditRow[]> {
  const supabase = await shiftDb();
  const from = startDate;
  const to = shiftDay(startDate, days - 1);

  const { data, error } = await supabase
    .from("roster_session")
    .select("date, part, roster_assignment(person_id)")
    .gte("date", from)
    .lte("date", to);
  if (error) console.error("getRosterEditRange failed", error);

  const byDate = new Map<string, { morningPersonIds: string[]; afternoonPersonIds: string[] }>();
  for (const s of (data ?? []) as unknown as Array<{
    date: string;
    part: Part;
    roster_assignment: { person_id: string }[] | null;
  }>) {
    const row = byDate.get(s.date) ?? { morningPersonIds: [], afternoonPersonIds: [] };
    const ids = (s.roster_assignment ?? []).map((a) => a.person_id);
    if (s.part === "morning") row.morningPersonIds = ids;
    else row.afternoonPersonIds = ids;
    byDate.set(s.date, row);
  }

  const out: RosterEditRow[] = [];
  for (let i = 0; i < days; i++) {
    const date = shiftDay(startDate, i);
    const row = byDate.get(date) ?? { morningPersonIds: [], afternoonPersonIds: [] };
    out.push({ date, ...row });
  }
  return out;
}

// ---------------------------------------------------------------------------
// End-of-shift email
// ---------------------------------------------------------------------------

/** Renee, Shayna, whoever, set from the settings screen, never in code. */
export async function getShiftEmailRecipients(): Promise<string[]> {
  const supabase = await shiftDb();
  const { data } = await supabase.from("org_settings").select("staff_shift_email_recipients").maybeSingle();
  return data?.staff_shift_email_recipients ?? [];
}


/** Who gets a health concern the moment it is raised. Empty means switched
 *  off (nothing is emailed, but the concern is still saved). */
export async function getHealthConcernRecipients(): Promise<string[]> {
  const supabase = await shiftDb();
  const { data } = await supabase.from("org_settings").select("health_concern_email_recipients").maybeSingle();
  return data?.health_concern_email_recipients ?? [];
}

export type SessionShiftRow = {
  /** Plain name from people ("Guest" for a guest): what their ticks are filed under. */
  personKey: string;
  /** Name to show: "Guest (Morgan)" for a guest. */
  personName: string;
  startedAt: string;
  endedAt: string | null;
  lateMinutes: number | null;
  lateReason: string | null;
  distanceM: number | null;
  autoClosed: boolean;
  /** Rostered start and end of the session, "HH:MM". */
  sessionStarts: string;
  sessionEnds: string;
  /** False when they signed in covering a session they were not rostered on. */
  rostered: boolean;
  endedEarlyReason: string | null;
  extendedMinutes: number | null;
  extendedReason: string | null;
  /** When a shift closed automatically was reopened (they carried on working). */
  reopenedAt: string | null;
  /** When this row was saved. For a normal sign-in that is the sign-in; for
   *  a shift entered afterwards it is when it was entered. */
  createdAt: string;
  /** Set when someone forgot to sign in and entered the shift afterwards:
   *  why the app wasn't used at the time. */
  enteredAfterwardsReason: string | null;
  date: string;
};

/** Every sign-in against (date, part), closed or not. The per-person
 *  blocks in the summary email are built from this. */
export async function getSessionShifts(date: string, part: Part): Promise<SessionShiftRow[]> {
  const supabase = await shiftDb();
  const session = await ensureRosterSession(date, part);
  const { data, error } = await supabase
    .from("shift_log")
    .select(
      "person_id, signed_in_at, signed_out_at, late_minutes, late_reason, signed_in_distance_m, auto_closed, " +
        "ended_early_reason, extended_minutes, extended_reason, reopened_at, created_at, entered_afterwards_reason, " +
        "guest_name, person:people(first_name, surname)",
    )
    .eq("date", date)
    .eq("part", part)
    .order("signed_in_at");
  if (error) console.error("getSessionShifts failed", error);

  const { data: assigned } = await supabase.from("roster_assignment").select("person_id").eq("session_id", session.id);
  const rosteredIds = new Set((assigned ?? []).map((a) => a.person_id as string));

  return ((data ?? []) as unknown as Array<{
    person_id: string;
    signed_in_at: string;
    signed_out_at: string | null;
    late_minutes: number | null;
    late_reason: string | null;
    signed_in_distance_m: number | null;
    auto_closed: boolean;
    ended_early_reason: string | null;
    extended_minutes: number | null;
    extended_reason: string | null;
    reopened_at: string | null;
    created_at: string;
    entered_afterwards_reason: string | null;
    guest_name: string | null;
    person: { first_name: string; surname: string } | null;
  }>).map((r) => ({
    // The tasks are filed under the plain name ("Guest"); this shift row
    // says which guest that was.
    personKey: r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown",
    personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.guest_name),
    startedAt: r.signed_in_at,
    endedAt: r.signed_out_at,
    lateMinutes: r.late_minutes,
    lateReason: r.late_reason,
    distanceM: r.signed_in_distance_m,
    autoClosed: r.auto_closed,
    sessionStarts: session.starts,
    sessionEnds: session.ends,
    rostered: rosteredIds.has(r.person_id),
    endedEarlyReason: r.ended_early_reason,
    extendedMinutes: r.extended_minutes,
    extendedReason: r.extended_reason,
    reopenedAt: r.reopened_at,
    createdAt: r.created_at,
    enteredAfterwardsReason: r.entered_afterwards_reason,
    date,
  }));
}

/** Are there any shifts still open against (date, part)? While there are,
 *  the summary email waits, it covers the whole session, not one person. */
export async function hasOpenShiftsForSession(date: string, part: Part): Promise<boolean> {
  const supabase = await shiftDb();
  const { count, error } = await supabase
    .from("shift_log")
    .select("id", { count: "exact", head: true })
    .eq("date", date)
    .eq("part", part)
    .is("signed_out_at", null);
  if (error) console.error("hasOpenShiftsForSession failed", error);
  return (count ?? 0) > 0;
}

export type SessionTasksRow = ShiftTaskRow;

/** Everything the session's email needs about tasks:
 *  - every task belonging to (date, part): done, not needed, still open,
 *    extras included;
 *  - any older task (carried over) that someone on this session ticked;
 *  - everything still open from before, so "outstanding" is the whole
 *    truth, not just this session's own list.
 *  Nothing is dropped because of who did it. */
export async function getSessionTasks(date: string, part: Part): Promise<SessionTasksRow[]> {
  const supabase = await shiftDb();
  const [goLive, own, older, shifts, activeTemplates] = await Promise.all([
    getGoLiveDate(),
    supabase.from("task_instance").select(INSTANCE_SELECT).eq("date", date).eq("part", part),
    supabase
      .from("task_instance")
      .select(INSTANCE_SELECT)
      .eq("status", "open")
      .or(part === "afternoon" ? `date.lt.${date},and(date.eq.${date},part.eq.morning)` : `date.lt.${date}`),
    supabase.from("shift_log").select("signed_in_at, signed_out_at").eq("date", date).eq("part", part),
    supabase.from("task_template").select("id").eq("active", true),
  ]);
  if (own.error) console.error("getSessionTasks failed", own.error);
  if (older.error) console.error("getSessionTasks: carried read failed", older.error);

  // Carried-over tasks ticked during this session: actioned inside the
  // window of the session's shifts, belonging to an earlier session.
  const times = (shifts.data ?? []) as Array<{ signed_in_at: string; signed_out_at: string | null }>;
  let doneCarried: InstanceRow[] = [];
  if (times.length) {
    const from = times.map((t) => t.signed_in_at).sort()[0];
    const to = times.some((t) => !t.signed_out_at)
      ? new Date().toISOString()
      : times
          .map((t) => t.signed_out_at as string)
          .sort()
          .reverse()[0];
    const { data } = await supabase
      .from("task_instance")
      .select(INSTANCE_SELECT)
      .in("status", ["done", "not_required"])
      .gte("actioned_at", from)
      .lte("actioned_at", to);
    doneCarried = ((data ?? []) as unknown as InstanceRow[]).filter(
      (r) => !(r.date === date && r.part === part) && (!goLive || r.date >= goLive),
    );
  }

  // Outstanding tasks from a task since taken off the checklist are not
  // reported (the day a new checklist starts is not about the old one).
  const current = new Set(((activeTemplates.data ?? []) as Array<{ id: string }>).map((t) => t.id));
  const isCurrent = (r: InstanceRow) => !r.template_id || current.has(r.template_id);

  const rows = new Map<string, ShiftTaskRow>();
  for (const r of (own.data ?? []) as unknown as InstanceRow[]) rows.set(r.id, toRow(r, false));
  for (const r of (older.data ?? []) as unknown as InstanceRow[])
    if (!rows.has(r.id) && (!goLive || r.date >= goLive) && isCurrent(r) && carriesOver(r))
      rows.set(r.id, toRow(r, true));
  for (const r of doneCarried) if (!rows.has(r.id)) rows.set(r.id, toRow(r, true));
  return [...rows.values()];
}

export type RequiredLeftRow = {
  id: string;
  title: string;
  date: string;
  part: Part;
  note: string | null;
  /** The shift that gave the reason now in `note`, if one did. */
  reasonShiftId: string | null;
  /** From an earlier shift (still open), not this session's own list. */
  carriedOver: boolean;
};

/** Required tasks still unticked for this session: its own, plus anything
 *  carried in from earlier that nobody has done (the "Not done last shift"
 *  box). Each needs a tick or a reason at END SHIFT. */
export async function getRequiredLeft(date: string, part: Part): Promise<RequiredLeftRow[]> {
  const supabase = await shiftDb();
  const cols = "id, title, date, part, note, template_id, reason_shift_id";
  const [goLive, templates, own, older] = await Promise.all([
    getGoLiveDate(),
    supabase.from("task_template").select("id").eq("active", true),
    supabase
      .from("task_instance")
      .select(cols)
      .eq("date", date)
      .eq("part", part)
      .eq("status", "open")
      .eq("required", true)
      .eq("is_extra", false)
      .order("sort_order"),
    supabase
      .from("task_instance")
      .select(cols)
      .eq("status", "open")
      .eq("required", true)
      .eq("carry_over", true)
      .or(part === "afternoon" ? `date.lt.${date},and(date.eq.${date},part.eq.morning)` : `date.lt.${date}`)
      .order("date")
      .order("sort_order"),
  ]);
  if (own.error) console.error("getRequiredLeft: own read failed", own.error);
  if (older.error) console.error("getRequiredLeft: carried read failed", older.error);

  type Raw = { id: string; title: string; date: string; part: Part; note: string | null; template_id: string | null; reason_shift_id: string | null };
  const current = new Set(((templates.data ?? []) as Array<{ id: string }>).map((t) => t.id));
  const map = (carriedOver: boolean) => (r: Raw): RequiredLeftRow => ({
    id: r.id,
    title: r.title,
    date: r.date,
    part: r.part,
    note: r.note,
    reasonShiftId: r.reason_shift_id,
    carriedOver,
  });
  const rows = new Map<string, RequiredLeftRow>();
  for (const r of (older.data ?? []) as unknown as Raw[]) {
    if ((!goLive || r.date >= goLive) && (!r.template_id || current.has(r.template_id))) rows.set(r.id, map(true)(r));
  }
  for (const r of (own.data ?? []) as unknown as Raw[]) rows.set(r.id, map(false)(r));
  return [...rows.values()];
}

export type SessionHandoverRow = { personName: string; body: string; createdAt: string; photoPaths: string[]; photoUrls?: string[] };

/** Handover log entries written during (date, part). */
export async function getSessionHandover(date: string, part: Part): Promise<SessionHandoverRow[]> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("handover_note")
    .select("body, created_at, photo_paths, person:people(first_name, surname), shift:shift_log!handover_note_shift_log_id_fkey(guest_name)")
    .eq("date", date)
    .eq("part", part)
    .order("created_at");
  if (error) console.error("getSessionHandover failed", error);
  return ((data ?? []) as unknown as Array<{
    body: string;
    created_at: string;
    photo_paths: string[] | null;
    shift: { guest_name: string | null } | null;
    person: { first_name: string; surname: string } | null;
  }>).map((r) => ({
    personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.shift?.guest_name),
    body: r.body,
    createdAt: r.created_at,
    photoPaths: r.photo_paths ?? [],
  }));
}

export type SessionHealthConcern = {
  personName: string;
  dogName: string | null;
  urgent: boolean;
  body: string;
  createdAt: string;
  photoPaths: string[];
  photoUrls?: string[];
};

/** Health concerns raised during (date, part). */
export async function getSessionHealthConcerns(date: string, part: Part): Promise<SessionHealthConcern[]> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("health_concern")
    .select("dog_name, urgent, body, created_at, photo_paths, person:people!health_concern_person_id_fkey(first_name, surname), shift:shift_log!health_concern_shift_log_id_fkey(guest_name)")
    .eq("date", date)
    .eq("part", part)
    .order("created_at");
  if (error) console.error("getSessionHealthConcerns failed", error);
  return ((data ?? []) as unknown as Array<{
    dog_name: string | null;
    urgent: boolean;
    body: string;
    photo_paths: string[] | null;
    shift: { guest_name: string | null } | null;
    created_at: string;
    person: { first_name: string; surname: string } | null;
  }>).map((r) => ({
    personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.shift?.guest_name),
    dogName: r.dog_name,
    urgent: r.urgent,
    body: r.body,
    createdAt: r.created_at,
    photoPaths: r.photo_paths ?? [],
  }));
}

// ---------------------------------------------------------------------------
// Health concerns list (Health concerns tab) and dog name suggestions
// ---------------------------------------------------------------------------

export type HealthConcernRow = {
  id: string;
  personName: string;
  dogName: string | null;
  urgent: boolean;
  body: string;
  date: string;
  part: Part;
  createdAt: string;
  resolvedAt: string | null;
  resolvedByName: string | null;
  resolvedNote: string | null;
  /** Short-lived links to the photos on it (see lib/shift-photos.ts). */
  photoUrls: string[];
};

/** Health concerns: not yet dealt with first, then the ones already dealt
 *  with (the archive), each newest first. */
export async function getHealthConcerns(limit = 500): Promise<HealthConcernRow[]> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("health_concern")
    .select(
      "id, dog_name, urgent, body, date, part, created_at, resolved_at, resolved_by_name, resolved_note, photo_paths, " +
        "person:people!health_concern_person_id_fkey(first_name, surname), shift:shift_log!health_concern_shift_log_id_fkey(guest_name)",
    )
    // Open ones first, so the limit can never cut one off.
    .order("resolved_at", { ascending: false, nullsFirst: true })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) console.error("getHealthConcerns failed", error);
  const rows = (data ?? []) as unknown as Array<{
    id: string;
    dog_name: string | null;
    urgent: boolean;
    body: string;
    date: string;
    part: Part;
    created_at: string;
    resolved_at: string | null;
    shift: { guest_name: string | null } | null;
    resolved_by_name: string | null;
    resolved_note: string | null;
    photo_paths: string[] | null;
    person: { first_name: string; surname: string } | null;
  }>;
  const signed = await signPhotoPaths(rows.flatMap((r) => r.photo_paths ?? []), 3600);
  const mapped: HealthConcernRow[] = rows.map((r) => ({
    id: r.id,
    personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.shift?.guest_name),
    dogName: r.dog_name,
    urgent: r.urgent,
    body: r.body,
    date: r.date,
    part: r.part,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    resolvedByName: r.resolved_by_name,
    resolvedNote: r.resolved_note,
    photoUrls: (r.photo_paths ?? []).map((p) => signed.get(p)).filter((u): u is string => !!u),
  }));
  mapped.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return [...mapped.filter((r) => !r.resolvedAt), ...mapped.filter((r) => r.resolvedAt)];
}

export type HealthWatchItem = {
  id: string;
  state: HealthWatchState;
  dogName: string | null;
  urgent: boolean;
  body: string;
  personName: string;
  createdAt: string;
  date: string;
  part: Part;
  resolvedAt: string | null;
  resolvedByName: string | null;
  resolvedNote: string | null;
};

/** The health concerns a shift's sidebar shows (see healthWatchState): its
 *  own, the previous shift's (keep an eye on the dog, dealt with or not), and
 *  any older one that has still not been dealt with. Open ones first. */
export async function getHealthWatch(current: { date: string; part: Part }): Promise<HealthWatchItem[]> {
  const supabase = await shiftDb();
  const since = shiftDay(current.date, -2);
  const { data, error } = await supabase
    .from("health_concern")
    .select(
      "id, dog_name, urgent, body, date, part, created_at, resolved_at, resolved_by_name, resolved_note, " +
        "person:people!health_concern_person_id_fkey(first_name, surname), shift:shift_log!health_concern_shift_log_id_fkey(guest_name)",
    )
    .or(`resolved_at.is.null,date.gte.${since}`)
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) {
    console.error("getHealthWatch failed", error);
    return [];
  }
  const items: HealthWatchItem[] = [];
  for (const r of (data ?? []) as unknown as Array<{
    id: string;
    dog_name: string | null;
    urgent: boolean;
    body: string;
    date: string;
    part: Part;
    created_at: string;
    resolved_at: string | null;
    resolved_by_name: string | null;
    resolved_note: string | null;
    person: { first_name: string; surname: string } | null;
    shift: { guest_name: string | null } | null;
  }>) {
    const state = healthWatchState({ date: r.date, part: r.part, resolved: r.resolved_at !== null }, current);
    if (!state) continue;
    items.push({
      id: r.id,
      state,
      dogName: r.dog_name,
      urgent: r.urgent,
      body: r.body,
      personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.shift?.guest_name),
      createdAt: r.created_at,
      date: r.date,
      part: r.part,
      resolvedAt: r.resolved_at,
      resolvedByName: r.resolved_by_name,
      resolvedNote: r.resolved_note,
    });
  }
  const rank = (i: HealthWatchItem) => (i.resolvedAt ? 1 : 0);
  return items.sort((a, b) => rank(a) - rank(b));
}

/** Dog names typed in the staff app before (health concerns, last year),
 *  offered as suggestions while typing. Nothing to maintain: a new dog is
 *  simply typed in full and is suggested from then on. Never read from the
 *  dog app. */
export async function getDogNameSuggestions(): Promise<string[]> {
  const supabase = await shiftDb();
  const since = shiftDay(shelterToday(), -365);
  const { data, error } = await supabase
    .from("health_concern")
    .select("dog_name")
    .gte("date", since)
    .not("dog_name", "is", null)
    .limit(1000);
  if (error) console.error("getDogNameSuggestions failed", error);
  const byKey = new Map<string, string>();
  for (const r of (data ?? []) as Array<{ dog_name: string | null }>) {
    const name = (r.dog_name ?? "").trim();
    if (name && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// "Nobody signed in" check (run by the scheduled checks)
// ---------------------------------------------------------------------------

export type UnattendedSession = {
  sessionId: string;
  date: string;
  part: Part;
  starts: string;
  ends: string;
  /** Full names of everyone rostered on it. */
  rostered: string[];
};

/** Today's rostered sessions that started at least `afterMinutes` ago, have
 *  not finished yet, have nobody signed in at all, and have not had this
 *  alert sent already. A session nobody is rostered on is never included
 *  (nobody was expected). */
export async function getUnattendedSessions(afterMinutes: number): Promise<UnattendedSession[]> {
  const supabase = await shiftDb();
  const date = shelterToday();
  const now = Date.now();

  const { data, error } = await supabase
    .from("roster_session")
    .select("id, date, part, starts, ends, no_show_alert_sent_at, roster_assignment(person:people(first_name, surname))")
    .eq("date", date)
    .is("no_show_alert_sent_at", null);
  if (error) {
    console.error("getUnattendedSessions failed", error);
    return [];
  }

  const out: UnattendedSession[] = [];
  for (const s of (data ?? []) as unknown as Array<{
    id: string;
    date: string;
    part: Part;
    starts: string;
    ends: string;
    roster_assignment: { person: { first_name: string; surname: string } | null }[] | null;
  }>) {
    const rostered = (s.roster_assignment ?? [])
      .map((a) => (a.person ? `${a.person.first_name} ${a.person.surname}`.trim() : null))
      .filter((n): n is string => n !== null);
    if (rostered.length === 0) continue;

    const startsAt = sessionInstant(s.date, String(s.starts)).getTime();
    const endsAt = sessionInstant(s.date, String(s.ends)).getTime();
    if (now < startsAt + afterMinutes * 60000 || now > endsAt) continue;

    const { count } = await supabase
      .from("shift_log")
      .select("id", { count: "exact", head: true })
      .eq("date", s.date)
      .eq("part", s.part);
    if ((count ?? 0) > 0) continue;

    out.push({
      sessionId: s.id,
      date: s.date,
      part: s.part,
      starts: String(s.starts).slice(0, 5),
      ends: String(s.ends).slice(0, 5),
      rostered,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Admin view (read only)
// ---------------------------------------------------------------------------

export type TodayShiftRow = {
  personName: string;
  part: Part;
  startedAt: string;
  endedAt: string | null;
  lateMinutes: number | null;
  lateReason: string | null;
  distanceM: number | null;
  autoClosed: boolean;
  enteredAfterwards: boolean;
};

/** Every shift signed in today, open ones first, for the admin view. */
export async function getTodayShifts(): Promise<TodayShiftRow[]> {
  const supabase = await shiftDb();
  const { data, error } = await supabase
    .from("shift_log")
    .select(
      "part, signed_in_at, signed_out_at, late_minutes, late_reason, signed_in_distance_m, auto_closed, " +
        "entered_afterwards_reason, guest_name, person:people!shift_log_person_id_fkey(first_name, surname)",
    )
    .eq("date", shelterToday())
    .order("signed_in_at");
  if (error) console.error("getTodayShifts failed", error);
  const rows = ((data ?? []) as unknown as Array<{
    part: Part;
    signed_in_at: string;
    signed_out_at: string | null;
    late_minutes: number | null;
    late_reason: string | null;
    signed_in_distance_m: number | null;
    auto_closed: boolean;
    entered_afterwards_reason: string | null;
    guest_name: string | null;
    person: { first_name: string; surname: string } | null;
  }>).map((r) => ({
    personName: withGuestName(r.person ? `${r.person.first_name} ${r.person.surname}`.trim() : "Unknown", r.guest_name),
    part: r.part,
    startedAt: r.signed_in_at,
    endedAt: r.signed_out_at,
    lateMinutes: r.late_minutes,
    lateReason: r.late_reason,
    distanceM: r.signed_in_distance_m != null ? Number(r.signed_in_distance_m) : null,
    autoClosed: r.auto_closed,
    enteredAfterwards: r.entered_afterwards_reason !== null,
  }));
  return [...rows.filter((r) => !r.endedAt), ...rows.filter((r) => r.endedAt)];
}
