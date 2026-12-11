"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getCurrentPerson } from "@/lib/auth";
import { markLeaveNoticesForShift } from "@/lib/leave-data";
import { cleanPhotoPaths } from "@/lib/shift-photos";
import { getAllDogNames, getMedication, medDueOn, rollsIntoAfternoon, type DoseReason } from "@/lib/care-data";
import {
  getActiveShiftPerson,
  setActiveShiftPerson,
  clearActiveShiftPerson,
} from "@/lib/shift-identity";
import {
  ensureRosterSession,
  getGuestPersonId,
  getOpenShift,
  getRegularPeople,
  getRequiredLeft,
  getShiftSettings,
  resolvePart,
  touchShiftActivity,
} from "@/lib/shift-data";
import {
  getShiftEmailPreview,
  maybeSendShiftEmail,
  sendCourseFinishedEmail,
  sendHealthConcernEmail,
  sendMissedDoseEmail,
  sendStockLowEmail,
  type EmailPreview,
} from "@/lib/shift-email";
import { createAdminClient } from "@/lib/supabase/admin";
import { GUEST_NAME_MAX, distanceMetres, firstName, isChartMedicine, minutesLate, parseYmd, sessionInstant, shelterToday, shiftDay, type Part } from "@/lib/shift";

type Result = { error: string } | { error?: undefined };

/** Gates that this device is allowed to use the staff app at all: the
 *  tablet's real Supabase Auth session, same check every other staff
 *  screen in this codebase uses. Doesn't say WHO is acting; see
 *  requireActingPerson for that. */
async function requireDeviceStaff() {
  const me = await getCurrentPerson();
  if (!me?.isStaff) return null;
  return me;
}

/** The person currently "picked" on the who's-on screen, the id every
 *  action below attributes to. Never trust a personId passed in from the
 *  client for this; it always comes from the server-read cookie. Every
 *  call also counts as activity on their open shift, so a genuinely busy
 *  shift never looks abandoned to the auto-close check.
 *
 *  `hasOpenShift` comes free from that same activity-touch query (it only
 *  matches a row when one exists with signed_out_at still null), worth
 *  keeping distinct from "identified on this device", see requireOnShift. */
async function requireActingPerson() {
  // Independent lookups, so run them together rather than one after the
  // other (each is a network round trip, and this runs on every tick).
  const [device, me] = await Promise.all([requireDeviceStaff(), getActiveShiftPerson()]);
  if (!device || !me) return null;

  const [late, settings] = await Promise.all([touchShiftActivity(me.id), getShiftSettings()]);
  // Signed in more than the grace period late, and hasn't said why yet:
  // the reason is required, so checklist actions refuse until it's given
  // (the screen also covers everything with a prompt for it).
  const lateBlocked =
    late !== null && late.lateMinutes !== null && late.lateMinutes > settings.lateAfterMinutes && !late.lateReason;
  return { ...me, lateBlocked, hasOpenShift: late !== null };
}

const VOLUNTEERS_NEEDED = "How many volunteers came this shift? Enter the number first (0 is fine).";

const NO_OPEN_SHIFT = "You don't have an open shift. Tap your name to sign in again.";

/** Same as requireActingPerson, but for anything that only makes sense
 *  during an actual shift (ticking, claiming, notes, extras): being
 *  "identified" on this device (the cookie) is not the same as having a
 *  shift actually open. Without this, a page left open from an earlier
 *  session, or one from before someone's shift was cleared or ended,
 *  could still tick tasks under their name with no shift running behind
 *  it: no timer, not shown as on shift, and the tick never touches the
 *  auto-close activity clock. Every checklist action below requires this,
 *  not just requireActingPerson. */
async function requireOnShift() {
  const me = await requireActingPerson();
  if (!me || !me.hasOpenShift) return null;
  return me;
}

const LATE_REASON_REQUIRED = "Please give your reason for being late first.";

/** How long after a session's end (plus any overtime logged) tapping your
 *  name reopens a shift that was closed automatically, rather than
 *  starting a new one: the auto-close wait plus this much. It has to be
 *  longer than the auto-close wait, or the shift would never still be
 *  reopenable by the time it had been closed. */
const REOPEN_MINUTES_AFTER_AUTOCLOSE = 180;
/** Signing back in this soon after pressing END SHIFT carries on the same shift. */
const REOPEN_MINUTES_AFTER_MANUAL_END = 30;

function bust() {
  revalidatePath("/shift");
}

// ---------------------------------------------------------------------------
// Who's on / sign in / sign out
// ---------------------------------------------------------------------------

/** Tap a name on the picker. If that person already has an open shift
 *  today (they stepped away and are coming back), just resume it, no
 *  new sign-in, no duplicate row (shift_log's unique index would refuse
 *  it anyway). If their shift for this session was closed automatically a
 *  little while ago, reopen it rather than starting a second one. Otherwise
 *  this is a fresh sign-in: capture the time, location (if given) and
 *  lateness against today's rostered start. */
export async function pickPerson(
  personId: string,
  rosteredPart: Part | null,
  lat: number | null,
  lng: number | null,
  guestNameInput: string | null = null,
): Promise<Result> {
  if (!(await requireDeviceStaff())) return { error: "Staff only." };

  const supabase = await createClient();
  const [{ data: person }, guestId] = await Promise.all([
    supabase.from("people").select("id").eq("id", personId).maybeSingle(),
    getGuestPersonId(),
  ]);
  if (!person) return { error: "That person wasn't found." };

  // The Guest tile: whoever taps it types their name, kept on the shift.
  const isGuest = guestId !== null && personId === guestId;
  const guestName = isGuest ? (guestNameInput ?? "").trim().replace(/\s+/g, " ") : null;
  if (isGuest && !guestName) return { error: "Please type your name first." };
  if (guestName && guestName.length > GUEST_NAME_MAX) return { error: `Please keep your name under ${GUEST_NAME_MAX} letters.` };
  const sameGuest = (stored: string | null) => !isGuest || (stored ?? "").toLowerCase() === (guestName ?? "").toLowerCase();

  const existing = await getOpenShift(personId);
  if (existing) {
    // Only one guest can be signed in at a time (one Guest tile).
    if (!sameGuest(existing.guestName)) {
      return {
        error: `${existing.guestName ?? "Someone"} is still signed in as Guest. They need to press END SHIFT before anyone else can use Guest.`,
      };
    }
    await setActiveShiftPerson(personId);
    bust();
    return {};
  }

  const date = shelterToday();
  const part = resolvePart(rosteredPart);
  const now = new Date();

  const [session, settings] = await Promise.all([ensureRosterSession(date, part), getShiftSettings()]);

  // If this person's shift for this same session was closed AUTOMATICALLY
  // earlier (they were still working but hadn't ticked anything for a
  // while), tapping their name again reopens that shift instead of starting
  // a second one. A second one would show them hours "late" and would then
  // be closed as zero length. Only within a few hours of the session's end:
  // after that, tapping a name is a genuinely new sign-in.
  // The same goes for a shift they ended themselves a moment ago (END SHIFT
  // then straight back in): within REOPEN_MINUTES_AFTER_MANUAL_END it is the
  // same shift carrying on, not a second row.
  const { data: lastShift } = await supabase
    .from("shift_log")
    .select("id, extended_minutes, guest_name, auto_closed, signed_out_at")
    .eq("person_id", personId)
    .eq("date", date)
    .eq("part", part)
    .not("signed_out_at", "is", null)
    .order("signed_in_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  // A different guest on the same tile is a new sign-in, never a reopen.
  if (lastShift && sameGuest(lastShift.guest_name)) {
    let canReopen = false;
    if (lastShift.auto_closed) {
      const endAt = sessionInstant(date, session.ends).getTime() + (lastShift.extended_minutes ?? 0) * 60000;
      const windowMin = settings.autocloseGraceMinutes + REOPEN_MINUTES_AFTER_AUTOCLOSE;
      canReopen = now.getTime() <= endAt + windowMin * 60000;
    } else if (lastShift.signed_out_at) {
      canReopen = now.getTime() - new Date(lastShift.signed_out_at).getTime() <= REOPEN_MINUTES_AFTER_MANUAL_END * 60000;
    }
    if (canReopen) {
      const { error: reopenErr } = await supabase
        .from("shift_log")
        .update({
          signed_out_at: null,
          auto_closed: false,
          ended_early_reason: null,
          reopened_at: now.toISOString(),
          last_activity_at: now.toISOString(),
        })
        .eq("id", lastShift.id);
      if (reopenErr) return { error: reopenErr.message };
      await setActiveShiftPerson(personId);
      bust();
      return {};
    }
  }

  // Lateness only means something for someone actually rostered on this
  // session. Covering for a colleague, or helping out unrostered, is never
  // "late": their start is simply when they signed in.
  const { data: assignment } = await supabase
    .from("roster_assignment")
    .select("id")
    .eq("session_id", session.id)
    .eq("person_id", personId)
    .maybeSingle();
  // Signing back in to a session they already worked (signed out, then tapped
  // their name again) is a return, not a late arrival: the first sign-in of the
  // session is the one that counts for lateness.
  const { data: earlier } = await supabase
    .from("shift_log")
    .select("guest_name")
    .eq("person_id", personId)
    .eq("roster_session_id", session.id)
    .limit(10);
  const returning = (earlier ?? []).some((r) => sameGuest(r.guest_name));
  const late = assignment && !returning ? minutesLate(now, session.starts) : 0;
  const lateMinutes = late > 0 ? late : null;

  let distanceM: number | null = null;
  if (lat != null && lng != null && settings.shelterLat != null && settings.shelterLng != null) {
    distanceM = Math.round(distanceMetres(lat, lng, settings.shelterLat, settings.shelterLng));
  }

  const { error } = await supabase.from("shift_log").insert({
    person_id: personId,
    roster_session_id: session.id,
    date,
    part,
    signed_in_at: now.toISOString(),
    signed_in_lat: lat,
    signed_in_lng: lng,
    signed_in_distance_m: distanceM,
    late_minutes: lateMinutes,
    guest_name: guestName,
  });
  // 23505 = they already have an open shift (a near-simultaneous double
  // tap), fine, just proceed as a resume.
  if (error && error.code !== "23505") return { error: error.message };

  // A fresh sign-in: any leave decision they haven't been shown yet gets
  // tied to this shift, so the sidebar shows it once (this shift only).
  if (!error) {
    const opened = await getOpenShift(personId);
    if (opened) await markLeaveNoticesForShift(personId, opened.id);
  }

  await setActiveShiftPerson(personId);
  bust();
  return {};
}

/** What the end-of-shift email would say for the caller's current shift,
 *  built by the same code that builds the real one. Sends nothing. */
export async function previewShiftEmail(): Promise<{ error: string } | { error?: undefined; preview: EmailPreview }> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const open = await getOpenShift(me.id);
  if (!open) return { error: "You don't have an open shift." };
  return { preview: await getShiftEmailPreview(open.date, open.part) };
}

/** Hand the tablet to someone else without ending the active person's
 *  shift, they can pick their own name and come back to this one later. */
export async function switchPerson(): Promise<void> {
  await clearActiveShiftPerson();
  bust();
}

/** The reason for a late sign-in. Required, so it can't be blank. */
export async function setLateReason(reason: string): Promise<Result> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const clean = reason.trim();
  if (!clean) return { error: "Please give a reason for being late." };
  const supabase = await createClient();
  const open = await getOpenShift(me.id);
  if (!open) return { error: "No open shift to add a reason to." };
  const { error } = await supabase.from("shift_log").update({ late_reason: clean }).eq("id", open.id);
  if (error) return { error: error.message };
  bust();
  return {};
}

/** Ending a shift more than the grace period before its rostered end (plus
 *  any overtime logged) needs a reason, which goes in the shift email. */
export async function endShift(earlyReason?: string): Promise<Result> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const supabase = await createClient();
  const open = await getOpenShift(me.id);
  if (!open) return { error: "You don't have an open shift." };

  const [session, settings] = await Promise.all([ensureRosterSession(open.date, open.part), getShiftSettings()]);
  const endsAt = sessionInstant(open.date, session.ends).getTime() + (open.extendedMinutes ?? 0) * 60000;
  const now = new Date();
  const earlyMin = Math.round((endsAt - now.getTime()) / 60000);
  const early = earlyMin > settings.lateAfterMinutes;
  const reason = (earlyReason ?? "").trim();
  if (early && !reason) return { error: "Please give a reason for finishing early." };
  // The volunteer count must be in before the shift can end (0 is fine).
  // The screen asks for it first; this stops an end without it.
  const { data: vc } = await supabase.from("roster_session").select("volunteer_count").eq("id", session.id).maybeSingle();
  if (vc?.volunteer_count == null) return { error: VOLUNTEERS_NEEDED };
  // Every End of Shift task must be ticked or have a reason (the screen
  // asks first); this stops an end without them.
  const left = await endOfShiftLeft(open.id, open.date, open.part);
  if (left.some((t) => !t.reason)) return { error: END_OF_SHIFT_NEEDED };

  const { error } = await supabase
    .from("shift_log")
    .update({ signed_out_at: now.toISOString(), ended_early_reason: early ? reason : null })
    .eq("id", open.id);
  if (error) return { error: error.message };
  await clearActiveShiftPerson();
  // No-op unless this was the last open shift on the session, see
  // maybeSendShiftEmail. Best-effort: a failed send here shouldn't stop
  // someone from actually ending their shift.
  await maybeSendShiftEmail(open.date, open.part).catch((e) => console.error("endShift: email failed", e));
  bust();
  return {};
}

const END_OF_SHIFT_NEEDED = "Tick each task, or say why it wasn't done, before ending the shift.";

export type EndOfShiftTask = {
  id: string;
  title: string;
  reason: string | null;
  /** "from Fri morning" for a task left by an earlier shift, else null. */
  from: string | null;
};

/** The session's required tasks still unticked (its own, and any left by
 *  earlier shifts that are still showing as "Not done last shift"), with the
 *  reason this shift has given. A reason on a task from an earlier shift is
 *  that shift's, not this one's, so it does not count as an answer. Empty
 *  unless this is the last shift still open on the session: lights off, gates
 *  locked and the rest are for whoever leaves last, not someone finishing
 *  while a colleague carries on. */
async function endOfShiftLeft(shiftId: string, date: string, part: Part): Promise<EndOfShiftTask[]> {
  const supabase = await createClient();
  const { count } = await supabase
    .from("shift_log")
    .select("id", { count: "exact", head: true })
    .eq("date", date)
    .eq("part", part)
    .is("signed_out_at", null)
    .neq("id", shiftId);
  if ((count ?? 0) > 0) return [];
  const rows = await getRequiredLeft(date, part);
  return rows.map((t) => ({
    id: t.id,
    title: t.title,
    reason: t.carriedOver ? (t.reasonShiftId === shiftId ? t.note?.trim() || null : null) : t.note?.trim() || null,
    from: t.carriedOver
      ? t.date === date
        ? `from this ${t.part}`
        : `from ${parseYmd(t.date).toLocaleDateString("en-AU", { weekday: "short" })} ${t.part}`
      : null,
  }));
}

/** Asked when END SHIFT is pressed: the required tasks not ticked yet. */
export async function getEndOfShiftLeft(): Promise<{ error: string } | { error?: undefined; tasks: EndOfShiftTask[] }> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  const open = await getOpenShift(me.id);
  if (!open) return { error: "You don't have an open shift." };
  return { tasks: await endOfShiftLeft(open.id, open.date, open.part) };
}

/** The END SHIFT box: each unticked required task is either ticked now or
 *  given a reason (which goes in the shift email, with the name of whoever
 *  gave it, and shows on the task for the next shift). All of them must be
 *  answered. */
export async function saveEndOfShift(answers: { id: string; done: boolean; reason: string }[]): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const open = await getOpenShift(me.id);
  if (!open) return { error: "You don't have an open shift." };
  const left = await endOfShiftLeft(open.id, open.date, open.part);
  const byId = new Map(answers.map((a) => [a.id, a]));
  for (const t of left) {
    const a = byId.get(t.id);
    if (!a || (!a.done && !a.reason.trim())) return { error: `"${t.title}": tick it, or say why it wasn't done.` };
  }
  const supabase = await createClient();
  const now = new Date().toISOString();
  const who = firstName(me.name);
  for (const t of left) {
    const a = byId.get(t.id)!;
    const typed = a.reason.trim();
    const reason = typed.endsWith(`(${who})`) ? typed : `${typed} (${who})`;
    const { error } = await supabase
      .from("task_instance")
      .update(
        a.done
          ? { status: "done", note: null, actioned_by: me.id, actioned_at: now }
          : { note: reason, reason_shift_id: open.id },
      )
      .eq("id", t.id)
      .eq("status", "open");
    if (error) return { error: error.message };
  }
  bust();
  return {};
}

/** Logs overtime: how many minutes past the rostered end they worked, and
 *  why. Replaces any earlier extension on the same shift. The shift then
 *  isn't auto-closed until that extra time has passed too. */
export async function extendShift(minutes: number, reason: string): Promise<Result> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const mins = Math.round(minutes);
  if (!Number.isFinite(mins) || mins < 1 || mins > 600) return { error: "Enter how many minutes you stayed on." };
  const clean = reason.trim();
  if (!clean) return { error: "Please say why you needed to stay longer." };
  const open = await getOpenShift(me.id);
  if (!open) return { error: "You don't have an open shift." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("shift_log")
    .update({ extended_minutes: mins, extended_reason: clean })
    .eq("id", open.id);
  if (error) return { error: error.message };
  bust();
  return {};
}

/** A dog health concern. Saved first (so it is never lost), then emailed
 *  straight away to whoever is set up to receive them. `emailed` says
 *  whether that email actually went, so the screen never claims Shayna was
 *  told when she wasn't. Not blocked by the late-reason prompt: this must
 *  always be possible. */
export async function flagHealthConcern(input: {
  body: string;
  dogName: string;
  urgent: boolean;
  photoPaths?: string[];
}): Promise<{ error?: string; emailed?: boolean }> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const body = input.body.trim();
  if (!body) return { error: "Describe the concern first." };
  const dogName = input.dogName.trim();
  if (!dogName) return { error: "Enter the dog's name." };
  const photoPaths = cleanPhotoPaths(input.photoPaths);
  if (!photoPaths) return { error: "Those photos could not be attached. Remove them and add them again." };
  const open = await getOpenShift(me.id);
  const part = open?.part ?? resolvePart(null);
  const date = open?.date ?? shelterToday();

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("health_concern")
    .insert({
      person_id: me.id,
      shift_log_id: open?.id ?? null,
      date,
      part,
      dog_name: dogName,
      urgent: input.urgent,
      body,
      photo_paths: photoPaths,
    })
    .select("id")
    .single();
  if (error || !data) return { error: error?.message ?? "Could not save the concern." };

  const emailed = await sendHealthConcernEmail({
    concernId: data.id,
    personName: me.name,
    part,
    date,
    dogName,
    urgent: input.urgent,
    body,
    photoPaths,
  }).catch((e) => {
    console.error("flagHealthConcern: email failed", e);
    return false;
  });
  return { emailed };
}

/** "Stocks low": what is running low (dry food or anything else), emailed to
 *  Shayna straight away, and a note in the handover log for the next shift.
 *  Not blocked by the late-reason prompt, like a health concern. `emailed`
 *  says whether the email actually went. */
export async function flagStockLow(what: string): Promise<{ error?: string; emailed?: boolean }> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const clean = what.trim().replace(/\s+/g, " ");
  if (!clean) return { error: "Say what is low." };
  if (clean.length > 200) return { error: "Please keep it under 200 characters." };
  const open = await getOpenShift(me.id);
  const part = open?.part ?? resolvePart(null);
  const date = open?.date ?? shelterToday();

  if (open) {
    const supabase = await createClient();
    const { error } = await supabase.from("handover_note").insert({
      person_id: me.id,
      shift_log_id: open.id,
      date,
      part,
      body: `Stocks low: ${clean}. Shayna has been told.`,
      is_auto: true,
    });
    if (error) return { error: error.message };
    revalidatePath("/shift/handover");
  }
  const emailed = await sendStockLowEmail({ personName: me.name, date, part, what: clean }).catch((e) => {
    console.error("flagStockLow: email failed", e);
    return false;
  });
  return { emailed };
}

// ---------------------------------------------------------------------------
// Checklist
// ---------------------------------------------------------------------------

export async function signOffTask(instanceId: string, note: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("task_instance")
    .update({
      status: "done",
      note: note.trim() || null,
      actioned_by: me.id,
      actioned_at: new Date().toISOString(),
    })
    .eq("id", instanceId);
  if (error) return { error: error.message };
  bust();
  return {};
}

export async function markTaskNotRequired(instanceId: string, note: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  if (!note.trim()) return { error: "Add a short note saying why it wasn't needed." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("task_instance")
    .update({
      status: "not_required",
      note: note.trim(),
      actioned_by: me.id,
      actioned_at: new Date().toISOString(),
    })
    .eq("id", instanceId);
  if (error) return { error: error.message };
  bust();
  return {};
}

/** "Can't be done now" on a task left by an earlier shift: some leftovers can
 *  never be done late ("Put cookers on overnight" for last night). It closes
 *  the task with a reason, as MISSED, not done: the shift email lists it under
 *  tasks not completed, and the next shift no longer sees it. Only for tasks
 *  from before this shift, never for your own. */
export async function markTaskMissed(instanceId: string, reason: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const clean = reason.trim();
  if (!clean) return { error: "Say why it can't be done now." };
  const open = await getOpenShift(me.id);
  if (!open) return { error: "You don't have an open shift." };
  const supabase = await createClient();
  const { data: t } = await supabase
    .from("task_instance")
    .select("id, date, part, status")
    .eq("id", instanceId)
    .maybeSingle();
  if (!t || t.status !== "open") return { error: "That task is already closed." };
  const earlier = t.date < open.date || (t.date === open.date && t.part === "morning" && open.part === "afternoon");
  if (!earlier) return { error: "That is one of this shift's own tasks. Tick it, or give a reason at END SHIFT." };
  const who = firstName(me.name);
  const note = clean.endsWith(`(${who})`) ? clean : `${clean} (${who})`;
  const { error } = await supabase
    .from("task_instance")
    .update({ status: "not_required", missed: true, note, actioned_by: me.id, actioned_at: new Date().toISOString() })
    .eq("id", instanceId)
    .eq("status", "open");
  if (error) return { error: error.message };
  bust();
  return {};
}

export async function reopenTask(instanceId: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("task_instance")
    .update({ status: "open", missed: false, actioned_by: null, actioned_at: null })
    .eq("id", instanceId);
  if (error) return { error: error.message };
  bust();
  return {};
}

export async function updateTaskNote(instanceId: string, note: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("task_instance")
    .update({ note: note.trim() || null })
    .eq("id", instanceId);
  if (error) return { error: error.message };
  return {};
}

/** Soft "this one's mine," not a lock. Claiming again (by anyone)
 *  overwrites who it's claimed by. */
export async function claimTask(instanceId: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("task_instance")
    .update({ claimed_by: me.id, claimed_at: new Date().toISOString() })
    .eq("id", instanceId);
  if (error) return { error: error.message };
  bust();
  return {};
}

export async function unclaimTask(instanceId: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("task_instance")
    .update({ claimed_by: null, claimed_at: null })
    .eq("id", instanceId);
  if (error) return { error: error.message };
  bust();
  return {};
}

/** A caretaker logging something off the standard checklist. Unlike the
 *  old dog-app "ad-hoc task" (admin only), any signed-in caretaker can
 *  add one of these, `is_extra` keeps it visually and structurally
 *  separate from the standard categorised list. */
export async function addExtraTask(title: string): Promise<Result> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  if (!title.trim()) return { error: "Say what you did." };
  const supabase = await createClient();
  const date = shelterToday();
  const open = await getOpenShift(me.id);
  const part = open?.part ?? resolvePart(null);
  const { error } = await supabase.from("task_instance").insert({
    date,
    part,
    category: null,
    title: title.trim(),
    is_extra: true,
    sort_order: 100,
  });
  if (error) return { error: error.message };
  bust();
  return {};
}

// ---------------------------------------------------------------------------
// Handover
// ---------------------------------------------------------------------------

export async function addHandoverNote(body: string, photoPaths?: string[]): Promise<Result> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  if (!body.trim()) return { error: "Write something first." };
  const photos = cleanPhotoPaths(photoPaths);
  if (!photos) return { error: "Those photos could not be attached. Remove them and add them again." };
  const supabase = await createClient();
  const date = shelterToday();
  const open = await getOpenShift(me.id);
  const part = open?.part ?? resolvePart(null);
  const { error } = await supabase.from("handover_note").insert({
    person_id: me.id,
    shift_log_id: open?.id ?? null,
    date,
    part,
    body: body.trim(),
    photo_paths: photos,
  });
  if (error) return { error: error.message };
  revalidatePath("/shift/handover");
  return {};
}

// ---------------------------------------------------------------------------
// Roster editing (admin only)
// ---------------------------------------------------------------------------

async function requireAdmin() {
  const me = await getCurrentPerson();
  return me?.isAdmin ? me : null;
}

/** Replaces the roster for a run of dates. Up to two people per session,
 *  covers the common case (one caretaker) and the frequent one (two on
 *  at once when all three are around and nobody's on leave). Each
 *  date/part gets its own roster_session (created via ensureRosterSession
 *  if it doesn't exist yet) and its existing assignments are replaced
 *  outright rather than merged, so re-saving a corrected row doesn't
 *  leave a stale name sitting alongside the new ones. */
export async function saveRosterEntries(
  entries: { date: string; morningPersonIds: string[]; afternoonPersonIds: string[] }[],
): Promise<Result> {
  if (!(await requireAdmin())) return { error: "Admin only." };
  // Past days are a record of who was rostered, which lateness and "covering"
  // in the shift emails were judged against. They can't be changed after
  // the fact; today and later can.
  const today = shelterToday();
  if (entries.some((e) => e.date < today)) return { error: "Past days can't be changed. Only today and later can." };
  const supabase = await createClient();

  for (const row of entries) {
    for (const part of ["morning", "afternoon"] as Part[]) {
      const personIds = (part === "morning" ? row.morningPersonIds : row.afternoonPersonIds).filter(Boolean);
      const session = await ensureRosterSession(row.date, part);

      const { error: delErr } = await supabase.from("roster_assignment").delete().eq("session_id", session.id);
      if (delErr) return { error: delErr.message };

      if (personIds.length) {
        const { error: insErr } = await supabase
          .from("roster_assignment")
          .insert(personIds.map((personId) => ({ session_id: session.id, person_id: personId })));
        if (insErr) return { error: insErr.message };
      }
    }
  }

  revalidatePath("/shift/roster");
  return {};
}

// ---------------------------------------------------------------------------
// Forgot to sign in
// ---------------------------------------------------------------------------

/** How many days back a forgotten shift can be entered (today counts as 0). */
const FORGOTTEN_SHIFT_DAYS_BACK = 2;

/** Someone worked a shift but didn't use the app at the time (forgot, or a
 *  stand-in did it for them). Records it afterwards with the times they
 *  give, marked "entered afterwards" with the reason, so their hours are on
 *  record and the shift email for that session goes out (or an UPDATED one,
 *  if it already went). Only for a session that has already finished. */
export async function recordForgottenShift(input: {
  personId: string;
  date: string;
  part: Part;
  starts: string;
  ends: string;
  reason: string;
}): Promise<Result> {
  if (!(await requireDeviceStaff())) return { error: "Staff only." };

  const people = await getRegularPeople();
  const person = people.find((p) => p.id === input.personId);
  if (!person) return { error: "Choose who worked the shift." };

  const today = shelterToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return { error: "Choose the day." };
  if (input.date > today || input.date < shiftDay(today, -FORGOTTEN_SHIFT_DAYS_BACK)) {
    return { error: `Only today or the last ${FORGOTTEN_SHIFT_DAYS_BACK} days can be entered.` };
  }
  if (input.part !== "morning" && input.part !== "afternoon") return { error: "Choose morning or afternoon." };
  const timeOk = (t: string) => /^\d{2}:\d{2}$/.test(t);
  if (!timeOk(input.starts) || !timeOk(input.ends)) return { error: "Enter the start and finish times." };
  const reason = input.reason.trim();
  if (!reason) return { error: "Please say why the app wasn't used at the time." };

  const startAt = sessionInstant(input.date, input.starts);
  const endAt = sessionInstant(input.date, input.ends);
  const now = new Date();
  if (endAt.getTime() <= startAt.getTime()) return { error: "The finish time must be after the start time." };
  if (endAt.getTime() > now.getTime()) return { error: "The finish time can't be in the future. Sign in normally instead." };
  if (endAt.getTime() - startAt.getTime() > 12 * 60 * 60000) return { error: "That's longer than 12 hours. Check the times." };

  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("shift_log")
    .select("id")
    .eq("person_id", person.id)
    .eq("date", input.date)
    .eq("part", input.part)
    .limit(1);
  if (existing && existing.length > 0) {
    return { error: `${person.name} already has a ${input.part} shift recorded for that day.` };
  }

  const session = await ensureRosterSession(input.date, input.part);
  const { data: assignment } = await supabase
    .from("roster_assignment")
    .select("id")
    .eq("session_id", session.id)
    .eq("person_id", person.id)
    .maybeSingle();
  const late = assignment ? minutesLate(startAt, session.starts) : 0;

  const { error } = await supabase.from("shift_log").insert({
    person_id: person.id,
    roster_session_id: session.id,
    date: input.date,
    part: input.part,
    signed_in_at: startAt.toISOString(),
    signed_out_at: endAt.toISOString(),
    last_activity_at: endAt.toISOString(),
    late_minutes: late > 0 ? late : null,
    entered_afterwards_reason: reason,
  });
  if (error) return { error: error.message };

  await maybeSendShiftEmail(input.date, input.part).catch((e) => console.error("recordForgottenShift: email failed", e));
  bust();
  return {};
}

// ---------------------------------------------------------------------------
// Health concerns: dealt with (admin), dog name suggestions
// ---------------------------------------------------------------------------

/** An admin marks a health concern as dealt with, with an optional note of
 *  what was done. */
export async function resolveHealthConcern(id: string, note: string): Promise<Result> {
  const me = await requireAdmin();
  if (!me) return { error: "Admin only." };
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("health_concern")
    .update({
      resolved_at: new Date().toISOString(),
      resolved_by_name: `${me.firstName} ${me.surname}`.trim() || null,
      resolved_note: note.trim() || null,
    })
    .eq("id", id)
    .is("resolved_at", null)
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "That concern has already been marked as dealt with." };
  revalidatePath("/shift/handover");
  return {};
}

/** Dog names typed before, for the health concern pop-up's suggestions. */
export async function dogNameSuggestions(): Promise<string[]> {
  if (!(await requireDeviceStaff())) return [];
  return getAllDogNames();
}

// ---------------------------------------------------------------------------
// Medication doses
// ---------------------------------------------------------------------------

/** The dose of `medicationId` due on the caller's current shift, if it is due
 *  (never trust a date or session from the screen). */
async function dueDoseForShift(medicationId: string) {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT } as const;
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED } as const;
  const open = await getOpenShift(me.id);
  if (!open) return { error: NO_OPEN_SHIFT } as const;
  const med = await getMedication(medicationId);
  if (!med) return { error: "That dose isn't due on this shift." } as const;
  if (!medDueOn(med, open.date, open.part)) {
    // A morning dose nobody recorded this morning, now on the afternoon list.
    const rolled = open.part === "afternoon" && rollsIntoAfternoon(med, open.date);
    if (rolled) {
      const supabase = await createClient();
      const { data: morning } = await supabase
        .from("medication_dose")
        .select("id")
        .eq("medication_id", medicationId)
        .eq("date", open.date)
        .eq("part", "morning")
        .maybeSingle();
      if (!morning) return { me, open, med } as const;
    }
    return { error: "That dose isn't due on this shift." } as const;
  }
  return { me, open, med } as const;
}

/** Tick a dose as given. */
export async function giveDose(medicationId: string): Promise<Result> {
  const r = await dueDoseForShift(medicationId);
  if ("error" in r) return { error: r.error as string };
  const supabase = await createClient();
  const { error } = await supabase.from("medication_dose").insert({
    medication_id: medicationId,
    date: r.open.date,
    part: r.open.part,
    status: "given",
    actioned_by: r.me.id,
  });
  if (error) return { error: error.code === "23505" ? "That dose has already been recorded." : error.message };
  bust();
  return {};
}

/** A heartworm chart line: staff checked the paper chart and no dose was due. */
export async function chartNoneDue(medicationId: string): Promise<Result> {
  const r = await dueDoseForShift(medicationId);
  if ("error" in r) return { error: r.error as string };
  if (!isChartMedicine(r.med.medicine)) return { error: "That medication isn't on a paper chart." };
  const supabase = await createClient();
  const { error } = await supabase.from("medication_dose").insert({
    medication_id: medicationId,
    date: r.open.date,
    part: r.open.part,
    status: "none_due",
    actioned_by: r.me.id,
  });
  if (error) return { error: error.code === "23505" ? "That dose has already been recorded." : error.message };
  bust();
  return {};
}

/** Untick a dose ticked "given" (or "none due") by mistake. A "not given" is never undone
 *  here: Shayna has already been told. */
export async function undoDose(medicationId: string): Promise<Result> {
  const r = await dueDoseForShift(medicationId);
  if ("error" in r) return { error: r.error as string };
  const supabase = await createClient();
  const { error } = await supabase
    .from("medication_dose")
    .delete()
    .eq("medication_id", medicationId)
    .eq("date", r.open.date)
    .eq("part", r.open.part)
    .in("status", ["given", "none_due"]);
  if (error) return { error: error.message };
  bust();
  return {};
}

/** A dose not given. The reason is required. Unless the dog is away, Shayna
 *  is emailed straight away. Either way a note goes in the handover log, so
 *  the next shift checks with Shayna before giving it. The dose is never put
 *  back on a later shift's list (no double doses). */
export async function doseNotGiven(
  medicationId: string,
  reason: DoseReason,
  note: string,
): Promise<{ error?: string; emailed?: boolean }> {
  if (!["refused", "vomited", "away", "other"].includes(reason)) return { error: "Choose why it wasn't given." };
  const clean = note.trim();
  if (reason === "other" && !clean) return { error: "Say why it wasn't given." };
  const r = await dueDoseForShift(medicationId);
  if ("error" in r) return { error: r.error as string };
  const supabase = await createClient();

  const { data: dose, error } = await supabase
    .from("medication_dose")
    .insert({
      medication_id: medicationId,
      date: r.open.date,
      part: r.open.part,
      status: "not_given",
      reason,
      note: clean || null,
      actioned_by: r.me.id,
    })
    .select("id")
    .single();
  if (error || !dose) return { error: error?.code === "23505" ? "That dose has already been recorded." : (error?.message ?? "Could not save.") };

  const why = reason === "other" ? clean : `${DOSE_REASON_TEXT[reason]}${clean ? ` (${clean})` : ""}`;
  const body =
    reason === "away"
      ? `${r.med.dogName} is away (vet, foster): ${r.med.medicine} not given${clean ? `. ${clean}` : ""}.`
      : `Medication for ${r.med.dogName} (${r.med.medicine}) not given: ${why}. Check with Shayna before giving it.`;
  await supabase.from("handover_note").insert({
    person_id: r.me.id,
    shift_log_id: r.open.id,
    date: r.open.date,
    part: r.open.part,
    body,
    is_auto: true,
  });

  let emailed = false;
  if (reason !== "away") {
    emailed = await sendMissedDoseEmail({
      personName: r.me.name,
      date: r.open.date,
      part: r.open.part,
      dogName: r.med.dogName,
      medicine: r.med.medicine,
      why,
    }).catch((e) => {
      console.error("doseNotGiven: email failed", e);
      return false;
    });
    if (emailed) await supabase.from("medication_dose").update({ emailed_at: new Date().toISOString() }).eq("id", dose.id);
  }
  bust();
  revalidatePath("/shift/handover");
  return { emailed };
}

/** "Course finished?" on a medication: a caretaker tells Shayna the course
 *  looks finished. It does NOT stop anything (only an admin does that, from
 *  the Medications page or the link in the email): it records who and when on
 *  the medication, leaves a note in the handover log, and emails Shayna. The
 *  medication keeps showing on the checklist until she stops it. */
export async function flagCourseFinished(medicationId: string, note: string): Promise<{ error?: string; emailed?: boolean }> {
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  if (me.lateBlocked) return { error: LATE_REASON_REQUIRED };
  const open = await getOpenShift(me.id);
  if (!open) return { error: NO_OPEN_SHIFT };
  const med = await getMedication(medicationId);
  if (!med || med.stoppedAt) return { error: "That medication has already been stopped." };
  if (med.finishFlaggedAt) return { error: "Shayna has already been told this course is finished." };
  const clean = note.trim().slice(0, 300);

  // Staff logins can't change medications (admin only), so this one field set
  // is written with the server's own access, after the checks above.
  const admin = createAdminClient();
  const { data: flagged, error } = await admin
    .from("medication")
    .update({ finish_flagged_at: new Date().toISOString(), finish_flagged_by: me.name, finish_note: clean || null })
    .eq("id", medicationId)
    .is("stopped_at", null)
    .is("finish_flagged_at", null)
    .select("token")
    .maybeSingle();
  if (error) return { error: error.message };
  if (!flagged) return { error: "Shayna has already been told this course is finished." };

  const supabase = await createClient();
  await supabase.from("handover_note").insert({
    person_id: me.id,
    shift_log_id: open.id,
    date: open.date,
    part: open.part,
    body: `${med.dogName}: ${me.name} says the ${med.medicine} course is finished${clean ? ` (${clean})` : ""}. Shayna has been told and will stop it. Keep giving it until she does.`,
    is_auto: true,
  });

  const emailed = await sendCourseFinishedEmail({
    personName: me.name,
    dogName: med.dogName,
    medicine: med.medicine,
    note: clean,
    token: (flagged as { token: string }).token,
  }).catch((e) => {
    console.error("flagCourseFinished: email failed", e);
    return false;
  });
  bust();
  revalidatePath("/shift/handover");
  revalidatePath("/shift/medications");
  return { emailed };
}

const DOSE_REASON_TEXT: Record<DoseReason, string> = {
  refused: "refused",
  vomited: "vomited it up",
  away: "dog is away",
  other: "other",
};

// ---------------------------------------------------------------------------
// Volunteer count
// ---------------------------------------------------------------------------

/** How many volunteers came, one number for the whole shift (two
 *  caretakers on together share it). 0 is fine. */
export async function setVolunteerCount(count: number): Promise<Result> {
  const n = Math.round(count);
  if (!Number.isFinite(n) || n < 0 || n > 200) return { error: "Enter the number of volunteers." };
  const me = await requireOnShift();
  if (!me) return { error: NO_OPEN_SHIFT };
  const open = await getOpenShift(me.id);
  if (!open) return { error: NO_OPEN_SHIFT };
  const session = await ensureRosterSession(open.date, open.part);
  const supabase = await createClient();
  const { error } = await supabase.from("roster_session").update({ volunteer_count: n }).eq("id", session.id);
  if (error) return { error: error.message };
  bust();
  return {};
}

// ---------------------------------------------------------------------------
// Handover notes: ticked off like checklist tasks
// ---------------------------------------------------------------------------

export async function tickHandoverNote(id: string, done: boolean): Promise<Result> {
  const me = await requireActingPerson();
  if (!me) return { error: "Pick who you are first." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("handover_note")
    .update(done ? { done_at: new Date().toISOString(), done_by_name: me.name } : { done_at: null, done_by_name: null })
    .eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/shift/handover");
  bust();
  return {};
}
