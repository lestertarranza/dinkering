"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { actionOk, actionErr, type ActionState } from "@/lib/action-state";
import { formatMoney, addCalendarDaysYmd, phTodayYmd } from "@/lib/format";
import { logAdminAction, logRsvpChange } from "@/lib/activity-log";
import {
  deleteBookingConfirmationFile,
  uploadBookingConfirmations,
} from "@/lib/booking-confirmation";
import { removeListedConfirmation } from "@/lib/booking-confirmation-list";
import {
  nextCode,
  resolveWalletOwner,
  round2,
} from "@/lib/ledger";
import { rebuildBookingSharesAtomic } from "@/lib/ledger-rpc";
import { revalidateClubFundCash } from "@/lib/cache-tags";
import {
  ABSENT_PENALTY,
  inEqualCourtSplit,
  lateCancelPlayerIds,
} from "@/lib/attendance";
import {
  admitWaitlistedPlayers,
  loadAttendanceRsvp,
  upsertAttendanceRsvp,
} from "@/lib/waitlist";
import { seedNewBookingAttendance } from "@/lib/auto-rsvp-seed";
import { adminSharePaymentNote } from "@/lib/admin-share-payment";
import { recordClubAdminSharePayments } from "@/lib/admin-share-payment-db";
import {
  defaultLateCancelCharge,
  parseHoldFee,
  seatHoldMoveSummary,
} from "@/lib/seat-hold";
import {
  bookedHoldError,
  moveOpenSeatHold,
  reconcileHoldsAfterShares,
  releaseBookingHolds,
  syncSeatHold,
} from "@/lib/seat-hold-db";
import { isMissingRelation } from "@/lib/account-fields";
import type { BookingStatus, ResponseStatus, ActualStatus } from "@/lib/types";

export async function createBooking(formData: FormData) {
  const { supabase } = await requireAdmin();
  const code =
    String(formData.get("booking_code") || "").trim() ||
    (await nextCode(supabase, "bookings", "booking_code", "PB"));

  // Upload confirmation screenshots if provided (supports multiple)
  const screenshotFiles = formData.getAll("confirmation_screenshot") as File[];
  const confirmation_urls = await uploadBookingConfirmations(screenshotFiles, code);

  const other_fees = parseFloat(String(formData.get("other_fees") || "0")) || 0;
  const status = String(formData.get("status") || "for_booking");
  const holdParsed = parseHoldFee(formData.get("hold_fee") || "200");
  if (!holdParsed.ok && status === "booked") return;
  const holdFee = holdParsed.ok ? holdParsed.fee : 200;

  const insertRow: Record<string, unknown> = {
    booking_code: code,
    play_date: String(formData.get("play_date")),
    venue: String(formData.get("venue") || "").trim() || null,
    booking_reference: String(formData.get("booking_reference") || "").trim() || null,
    other_fees,
    total_booking_cost: other_fees, // courts not added yet; trigger will update
    status,
    notes: String(formData.get("notes") || "").trim() || null,
    confirmation_urls,
    hold_fee: holdFee,
  };
  let { data, error: insertError } = await supabase
    .from("bookings")
    .insert(insertRow)
    .select("id")
    .single();
  if (insertError && isMissingRelation(insertError)) {
    delete insertRow.hold_fee;
    const retry = await supabase.from("bookings").insert(insertRow).select("id").single();
    data = retry.data;
  }

  // Auto-add every active player. Hosts with auto_rsvp_going start as Going.
  if (data?.id) {
    await seedNewBookingAttendance(supabase, {
      bookingId: data.id as string,
      bookingCode: code,
    });
  }

  revalidatePath("/admin/bookings");
  if (data?.id) redirect(`/admin/bookings/${data.id}`);
}

export async function updateBooking(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const id = String(formData.get("id"));
  const play_date = String(formData.get("play_date"));
  if (!play_date) return actionErr("Play date is required.");
  const { supabase } = await requireAdmin();

  // Upload any new confirmation screenshots and append to the existing list.
  const screenshotFiles = formData.getAll("confirmation_screenshot") as File[];
  const newUrls = await uploadBookingConfirmations(
    screenshotFiles,
    `PB-${id.slice(0, 8)}`,
  );

  const status = String(formData.get("status") || "for_booking");
  const holdParsed = parseHoldFee(formData.get("hold_fee") || "200");
  if (!holdParsed.ok) return actionErr(holdParsed.error);
  if (status === "booked") {
    const blocked = await bookedHoldError(supabase, id, holdParsed.fee);
    if (blocked) return actionErr(blocked);
  }

  const updateData: Record<string, unknown> = {
    booking_code: String(formData.get("booking_code") || "").trim() || null,
    play_date,
    venue: String(formData.get("venue") || "").trim() || null,
    booking_reference: String(formData.get("booking_reference") || "").trim() || null,
    other_fees: parseFloat(String(formData.get("other_fees") || "0")) || 0,
    status,
    notes: String(formData.get("notes") || "").trim() || null,
    hold_fee: holdParsed.fee,
  };

  if (newUrls.length > 0) {
    const { data: existing } = await supabase
      .from("bookings")
      .select("confirmation_urls")
      .eq("id", id)
      .single();
    const current = (existing?.confirmation_urls as string[] | null) ?? [];
    updateData.confirmation_urls = [...current, ...newUrls];
  }

  const { error: updateError } = await supabase.from("bookings").update(updateData).eq("id", id);
  if (updateError && isMissingRelation(updateError)) {
    delete updateData.hold_fee;
    const retry = await supabase.from("bookings").update(updateData).eq("id", id);
    if (retry.error) return actionErr("Could not save the booking.");
  } else if (updateError) {
    return actionErr("Could not save the booking.");
  }
  if (status === "cancelled" || status === "refunded") {
    await releaseBookingHolds(supabase, id);
  }

  // Re-sync total_booking_cost after other_fees may have changed
  await supabase.rpc("sync_booking_total", { p_booking_id: id });

  revalidatePath(`/admin/bookings/${id}`);
  revalidatePath("/admin/bookings");
  return actionOk("Booking saved.");
}

export async function addBookingConfirmations(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const id = String(formData.get("booking_id") || "");
  if (!id) return actionErr("Missing booking.");
  const { supabase } = await requireAdmin();
  const screenshotFiles = formData.getAll("confirmation_screenshot") as File[];
  const newUrls = await uploadBookingConfirmations(
    screenshotFiles,
    `PB-${id.slice(0, 8)}`,
  );
  if (newUrls.length === 0) return actionErr("Choose a screenshot to upload.");
  const { data: existing } = await supabase
    .from("bookings")
    .select("confirmation_urls")
    .eq("id", id)
    .single();
  const current = (existing?.confirmation_urls as string[] | null) ?? [];
  const { error } = await supabase
    .from("bookings")
    .update({ confirmation_urls: [...current, ...newUrls] })
    .eq("id", id);
  if (error) return actionErr("Could not save the screenshot.");
  revalidatePath(`/admin/bookings/${id}`);
  revalidatePath("/admin/bookings");
  return actionOk("Screenshot added.");
}

export async function setBookingStatus(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const id = String(formData.get("id"));
  const status = String(formData.get("status")) as BookingStatus;
  const { supabase, user } = await requireAdmin();
  if (status === "booked") {
    const { data: current } = await supabase
      .from("bookings")
      .select("hold_fee")
      .eq("id", id)
      .maybeSingle();
    const blocked = await bookedHoldError(supabase, id, current?.hold_fee ?? "");
    if (blocked) return actionErr(blocked);
  }
  await supabase.from("bookings").update({ status }).eq("id", id);
  if (status === "cancelled" || status === "refunded") {
    await releaseBookingHolds(supabase, id);
  }

  // When a game is marked Played, treat everyone who committed as "Going" as
  // Attended by default so they're all included in the cost split without the
  // admin having to confirm each player one by one. Only fills rows that have
  // no actual status yet, so any prior manual override (e.g. Absent) is kept.
  if (status === "played") {
    await supabase
      .from("booking_attendance")
      .update({ actual_status: "attended", confirmed_by_admin: true })
      .eq("booking_id", id)
      .eq("response_status", "going")
      .is("actual_status", null);
  }

  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: id,
    action: `Marked ${status}`,
  });

  revalidatePath(`/admin/bookings/${id}`);
  revalidatePath("/admin/bookings");
  return actionOk(`Booking marked as ${status}.`);
}

/** Remove one confirmation screenshot. The others on the booking stay. */
export async function removeBookingConfirmation(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const id = String(formData.get("booking_id") || "");
  const url = String(formData.get("url") || "");
  const index = Number(formData.get("index"));
  if (!id || !url) return actionErr("Missing booking or screenshot.");
  const { supabase, user } = await requireAdmin();
  const { data: existing, error: readError } = await supabase
    .from("bookings")
    .select("confirmation_urls, confirmation_url")
    .eq("id", id)
    .single();
  if (readError || !existing) return actionErr("Could not find that booking.");
  const removed = removeListedConfirmation(
    existing.confirmation_urls as string[] | null,
    existing.confirmation_url as string | null,
    index,
    url,
  );
  if (!removed.ok) return actionErr(removed.error);
  const { error } = await supabase
    .from("bookings")
    .update({
      confirmation_urls: removed.nextUrls,
      confirmation_url: null,
    })
    .eq("id", id);
  if (error) return actionErr("Could not remove the screenshot.");
  await deleteBookingConfirmationFile(removed.removedUrl);
  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: id,
    action: "Removed a confirmation screenshot",
  });
  revalidatePath(`/admin/bookings/${id}`);
  revalidatePath("/admin/bookings");
  return actionOk("Screenshot removed.");
}

/** Add a player to a booking's roster (creates an attendance row). */
export async function addAttendee(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const player_id = String(formData.get("player_id"));
  if (!player_id) return actionErr("Select a player to add.");
  const { supabase } = await requireAdmin();
  const { data: player } = await supabase
    .from("players")
    .select("name")
    .eq("id", player_id)
    .single();
  await supabase
    .from("booking_attendance")
    .upsert(
      { booking_id, player_id, response_status: "no_response" },
      { onConflict: "booking_id,player_id", ignoreDuplicates: true },
    );
  revalidatePath(`/admin/bookings/${booking_id}`);
  return actionOk(`${player?.name ?? "Player"} added to roster.`);
}

/** Add every active player to a booking's roster in one click. */
export async function addAllActivePlayers(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  if (!booking_id) return actionErr("Missing booking.");
  const { supabase } = await requireAdmin();
  const { data: players } = await supabase
    .from("players")
    .select("id")
    .eq("active_status", "active");
  const rows = (players ?? []).map((p) => ({
    booking_id,
    player_id: p.id as string,
    response_status: "no_response" as ResponseStatus,
  }));
  if (rows.length > 0) {
    await supabase
      .from("booking_attendance")
      .upsert(rows, {
        onConflict: "booking_id,player_id",
        ignoreDuplicates: true,
      });
  }
  revalidatePath(`/admin/bookings/${booking_id}`);
  return actionOk(`Added ${rows.length} active player${rows.length === 1 ? "" : "s"} to roster.`);
}

/** Admin records or overrides a player's RSVP response. */
export async function setResponse(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const player_id = String(formData.get("player_id"));
  const response_status = String(
    formData.get("response_status"),
  ) as ResponseStatus;
  const { supabase, user } = await requireAdmin();
  const [{ data: player }, { data: booking }] = await Promise.all([
    supabase.from("players").select("name").eq("id", player_id).single(),
    supabase.from("bookings").select("booking_code").eq("id", booking_id).single(),
  ]);
  const existing = await loadAttendanceRsvp(supabase, booking_id, player_id);
  const prevStatus = existing.response_status ?? "no_response";
  const saved = await upsertAttendanceRsvp(supabase, {
    booking_id,
    player_id,
    response_status,
    prevStatus,
    prevWaitlistedAt: existing.waitlisted_at,
  });
  if (saved.error) return actionErr(saved.error.message);
  await syncSeatHold(supabase, {
    bookingId: booking_id,
    playerId: player_id,
    nextStatus: response_status,
    prevStatus,
    waived: true,
    bookingCode: booking?.booking_code ?? null,
  });
  await logRsvpChange({
    playerId: player_id,
    bookingId: booking_id,
    playerName: player?.name ?? null,
    bookingCode: booking?.booking_code ?? null,
    from: prevStatus,
    to: response_status,
    actorEmail: user.email ?? null,
    via: "admin",
  });
  if (prevStatus === "going" && response_status !== "going") {
    await admitWaitlistedPlayers(supabase, booking_id);
  }
  revalidatePath(`/admin/bookings/${booking_id}`);
  revalidatePath(`/admin/players/${player_id}`);
  return actionOk("RSVP updated.");
}

/** Set RSVP for every checked player on the roster. */
export async function bulkSetResponse(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const response_status = String(
    formData.get("response_status"),
  ) as ResponseStatus;
  const ids = formData.getAll("player_ids").map(String).filter(Boolean);
  if (!booking_id) return actionErr("Missing booking.");
  if (ids.length === 0) return actionErr("Select at least one player.");
  const allowed: ResponseStatus[] = ["going", "not_going", "no_response", "waitlist"];
  if (!allowed.includes(response_status)) return actionErr("Invalid RSVP.");
  const { supabase, user } = await requireAdmin();
  const { data: existingRows } = await supabase
    .from("booking_attendance")
    .select("*")
    .eq("booking_id", booking_id)
    .in("player_id", ids);
  const existingByPlayer = new Map(
    ((existingRows ?? []) as {
      player_id: string;
      response_status: string;
      waitlisted_at?: string | null;
    }[]).map((r) => [r.player_id, r]),
  );
  for (const player_id of ids) {
    const prev = existingByPlayer.get(player_id);
    const saved = await upsertAttendanceRsvp(supabase, {
      booking_id,
      player_id,
      response_status,
      prevStatus: (prev?.response_status as ResponseStatus) ?? "no_response",
      prevWaitlistedAt: prev?.waitlisted_at ?? null,
    });
    if (saved.error) return actionErr(saved.error.message);
    await syncSeatHold(supabase, {
      bookingId: booking_id,
      playerId: player_id,
      nextStatus: response_status,
      prevStatus: (prev?.response_status as ResponseStatus) ?? "no_response",
      waived: true,
    });
  }
  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: booking_id,
    action: `Bulk RSVP → ${response_status}`,
    details: `${ids.length} player(s)`,
  });
  await admitWaitlistedPlayers(supabase, booking_id);
  revalidatePath(`/admin/bookings/${booking_id}`);
  return actionOk(`Set ${ids.length} player${ids.length === 1 ? "" : "s"} to ${response_status}.`);
}

/** Mark every still-unconfirmed roster row as Absent. */
export async function markRemainingAbsent(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  if (!booking_id) return actionErr("Missing booking.");
  const { supabase, user } = await requireAdmin();
  const { data, error } = await supabase
    .from("booking_attendance")
    .update({ actual_status: "absent", confirmed_by_admin: true })
    .eq("booking_id", booking_id)
    .is("actual_status", null)
    .select("id");
  if (error) return actionErr(error.message);
  const n = (data ?? []).length;
  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: booking_id,
    action: "Marked remaining Absent",
    details: `${n} player(s)`,
  });
  revalidatePath(`/admin/bookings/${booking_id}`);
  return actionOk(
    n === 0
      ? "Everyone already has an attendance status."
      : `Marked ${n} remaining player${n === 1 ? "" : "s"} Absent.`,
  );
}

/** Confirm actual attendance after the game. */
/** Quick single-player attendance confirm — one click from the row button. */
export async function setPlayerActualStatus(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const player_id = String(formData.get("player_id"));
  const actual_status = String(
    formData.get("actual_status") || "attended",
  ) as ActualStatus;
  const allowed: ActualStatus[] = ["attended", "absent", "late_cancel", "guest"];
  if (!allowed.includes(actual_status)) {
    return actionErr("Invalid attendance status.");
  }
  const { supabase } = await requireAdmin();
  const { error } = await supabase
    .from("booking_attendance")
    .upsert(
      { booking_id, player_id, actual_status, confirmed_by_admin: true },
      { onConflict: "booking_id,player_id" },
    );
  if (error) return actionErr(error.message);
  revalidatePath(`/admin/bookings/${booking_id}`);
  return null;
}

export async function confirmAttendance(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const { supabase } = await requireAdmin();
  const ids = formData.getAll("attendee_ids").map(String);

  for (const player_id of ids) {
    const actual = String(
      formData.get(`actual-${player_id}`) || "absent",
    ) as ActualStatus;
    await supabase
      .from("booking_attendance")
      .upsert(
        {
          booking_id,
          player_id,
          actual_status: actual,
          confirmed_by_admin: true,
        },
        { onConflict: "booking_id,player_id" },
      );
  }
  revalidatePath(`/admin/bookings/${booking_id}`);
  return actionOk(`Attendance saved for ${ids.length} player${ids.length === 1 ? "" : "s"}.`);
}

type ShareRow = {
  player_id: string;
  share_units: number;
  override_share_amount: number | null;
};

type BookingRecord = {
  id: string;
  play_date: string;
  booking_code: string | null;
  total_booking_cost: number;
};

/**
 * Generate booking shares from the submitted roster.
 */
export async function generateShares(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const { supabase, user } = await requireAdmin();

  const { data: booking } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", booking_id)
    .single();
  if (!booking) return actionErr("Booking not found.");

  // Require at least one court before generating shares.
  const { count: courtCount } = await supabase
    .from("booking_courts")
    .select("id", { count: "exact", head: true })
    .eq("booking_id", booking_id);
  if ((courtCount ?? 0) === 0) {
    return actionErr("Add at least one court to this booking before generating shares.");
  }

  const playerIds = formData
    .getAll("share_player_ids")
    .map(String)
    .filter((pid) => formData.get(`include-${pid}`) === "on");

  const rows: ShareRow[] = playerIds.map((pid) => {
    const units = parseFloat(String(formData.get(`units-${pid}`) || "1")) || 0;
    const overrideRaw = String(formData.get(`override-${pid}`) || "").trim();
    const override = overrideRaw === "" ? null : parseFloat(overrideRaw);
    return { player_id: pid, share_units: units, override_share_amount: override };
  });

  if (rows.length === 0) {
    return actionErr("Select at least one player to include in shares.");
  }

  const { data: attendance } = await supabase
    .from("booking_attendance")
    .select("player_id, actual_status")
    .eq("booking_id", booking_id);
  const attendanceRows = (attendance ?? []) as {
    player_id: string;
    actual_status?: string | null;
  }[];
  const lateIds = lateCancelPlayerIds(attendanceRows);
  const absentIds = new Set(
    attendanceRows
      .filter((row) => row.actual_status === "absent")
      .map((row) => row.player_id),
  );

  try {
    await rebuildBookingSharesAtomic(
      supabase,
      booking as BookingRecord,
      rows,
      lateIds,
      absentIds,
    );
  } catch (e) {
    return actionErr(
      e instanceof Error ? e.message : "Could not generate shares.",
    );
  }

  await reconcileHoldsAfterShares(
    supabase,
    booking_id,
    rows.map((r) => r.player_id),
  );
  revalidateClubFundCash();
  revalidatePath(`/admin/bookings/${booking_id}`);
  revalidatePath("/admin");
  const absentCharged = rows.filter(
    (r) =>
      absentIds.has(r.player_id) &&
      r.override_share_amount != null &&
      r.override_share_amount > 0,
  );
  const absentTotal = round2(
    absentCharged.reduce((sum, row) => sum + Number(row.override_share_amount), 0),
  );
  const lateCount = rows.filter(
    (r) =>
      lateIds.has(r.player_id) &&
      r.override_share_amount != null &&
      r.override_share_amount > 0,
  ).length;
  const courtTotal = Number(booking.total_booking_cost);
  const seatPool = round2(Math.max(0, courtTotal - absentTotal));
  const absentNote =
    absentCharged.length > 0
      ? ` ${absentCharged.length} absent ${absentCharged.length === 1 ? "player" : "players"} at ${formatMoney(absentTotal)} came out of the court cost first, so attendees split ${formatMoney(seatPool)}.`
      : "";
  const lateNote =
    lateCount > 0
      ? ` ${lateCount} late-cancel ${lateCount === 1 ? "penalty was" : "penalties were"} added on top.`
      : "";
  const adminPay = await recordClubAdminSharePayments(
    supabase,
    booking_id,
    user,
  );
  if (adminPay.payments.length > 0) {
    revalidateClubFundCash();
    revalidatePath(`/admin/bookings/${booking_id}`);
    revalidatePath("/admin/payments");
    revalidatePath("/admin");
  }
  const adminNote = adminSharePaymentNote(adminPay);
  return actionOk(
    `Shares generated for ${formatMoney(courtTotal)}.${absentNote}${lateNote}${adminNote}`,
  );
}

/**
 * One-click: split the court equally among players who used a seat
 * (attended / guest, or Going if attendance is not confirmed yet).
 * Late cancel is skipped; add a penalty with Override ₱ on Generate shares.
 */
export async function chargeAttendees(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const { supabase, user } = await requireAdmin();

  const { data: booking } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", booking_id)
    .single();
  if (!booking) return actionErr("Booking not found.");

  // Require at least one court.
  const { count: cCount } = await supabase
    .from("booking_courts")
    .select("id", { count: "exact", head: true })
    .eq("booking_id", booking_id);
  if ((cCount ?? 0) === 0) {
    return actionErr("Add at least one court to this booking before charging attendees.");
  }

  const { data: roster } = await supabase
    .from("booking_attendance")
    .select("player_id, response_status, actual_status")
    .eq("booking_id", booking_id);

  const included = (roster ?? []).filter((r) =>
    inEqualCourtSplit({
      actual_status: r.actual_status as string | null,
      response_status: r.response_status as string | null,
    }),
  );
  if (included.length === 0) {
    return actionErr("No players on a court seat — confirm attendance or RSVP first.");
  }

  const courtTotal = Number(booking.total_booking_cost);
  const perSeat = defaultLateCancelCharge(courtTotal, included.length);
  const absentRows = (roster ?? []).filter(
    (r) => (r.actual_status as string | null) === "absent",
  );
  const lateRows = (roster ?? []).filter(
    (r) => (r.actual_status as string | null) === "late_cancel",
  );
  const absentTotal = round2(absentRows.length * ABSENT_PENALTY);
  const seatPool = round2(Math.max(0, courtTotal - absentTotal));
  const rows: ShareRow[] = [
    ...included.map((r) => ({
      player_id: r.player_id as string,
      share_units: 1,
      override_share_amount: null,
    })),
    ...absentRows.map((r) => ({
      player_id: r.player_id as string,
      share_units: 0,
      override_share_amount: ABSENT_PENALTY,
    })),
    ...lateRows
      .filter(() => perSeat > 0)
      .map((r) => ({
        player_id: r.player_id as string,
        share_units: 0,
        override_share_amount: perSeat,
      })),
  ];

  const lateIds = lateCancelPlayerIds(
    (roster ?? []) as { player_id: string; actual_status?: string | null }[],
  );
  const absentIds = new Set(absentRows.map((r) => r.player_id as string));

  try {
    await rebuildBookingSharesAtomic(
      supabase,
      booking as BookingRecord,
      rows,
      lateIds,
      absentIds,
    );
  } catch (e) {
    return actionErr(
      e instanceof Error ? e.message : "Could not charge attendees.",
    );
  }

  await reconcileHoldsAfterShares(
    supabase,
    booking_id,
    rows.map((r) => r.player_id),
  );
  revalidateClubFundCash();
  revalidatePath(`/admin/bookings/${booking_id}`);
  revalidatePath("/admin");
  const absentNote =
    absentRows.length > 0
      ? ` ${absentRows.length} absent ${absentRows.length === 1 ? "player" : "players"} at ${formatMoney(ABSENT_PENALTY)} each came out of the court cost first.`
      : "";
  const lateNote =
    lateRows.length > 0 && perSeat > 0
      ? ` ${lateRows.length} late cancel ${lateRows.length === 1 ? "penalty" : "penalties"} of ${formatMoney(perSeat)} ${lateRows.length === 1 ? "was" : "were"} added on top.`
      : "";
  const adminPay = await recordClubAdminSharePayments(
    supabase,
    booking_id,
    user,
  );
  if (adminPay.payments.length > 0) {
    revalidateClubFundCash();
    revalidatePath(`/admin/bookings/${booking_id}`);
    revalidatePath("/admin/payments");
    revalidatePath("/admin");
  }
  const adminNote = adminSharePaymentNote(adminPay);
  return actionOk(
    `Charged ${included.length} player${included.length === 1 ? "" : "s"} (${formatMoney(seatPool)} split equally).${absentNote}${lateNote}${adminNote}`,
  );
}

export async function deleteBooking(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const id = String(formData.get("id"));
  const { supabase, user } = await requireAdmin();
  const { data: shares } = await supabase
    .from("booking_shares")
    .select("id")
    .eq("booking_id", id);
  if ((shares ?? []).length > 0) {
    await supabase.from("bookings").update({ status: "cancelled" }).eq("id", id);
    await releaseBookingHolds(supabase, id);
    await logAdminAction(supabase, user, {
      entityType: "booking",
      entityId: id,
      action: "Cancelled (had shares)",
    });
    revalidatePath(`/admin/bookings/${id}`);
    revalidatePath("/admin/bookings");
    return actionOk(
      "Booking cancelled — it had shares, so it was marked cancelled instead of deleted.",
    );
  }
  await releaseBookingHolds(supabase, id);
  await supabase.from("bookings").delete().eq("id", id);
  revalidatePath("/admin/bookings");
  redirect("/admin/bookings");
}

/**
 * Quick "mark as paid" directly from the booking detail page.
 * Records a payment for the outstanding share amount for a specific player
 * or group, tagged to this booking. Respects group wallet routing.
 */
export async function markBookingSharePaid(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id") || "");
  const payerKey = String(formData.get("payer") || "");
  const amount = Math.abs(
    parseFloat(String(formData.get("amount") || "0")),
  );
  const payment_date =
    String(formData.get("payment_date") || "") ||
    phTodayYmd();

  if (!booking_id || !payerKey || !amount)
    return actionErr("Missing required fields.");

  const player_id = payerKey.startsWith("p:") ? payerKey.slice(2) : null;
  const group_id = payerKey.startsWith("g:") ? payerKey.slice(2) : null;
  if (!player_id && !group_id)
    return actionErr("Invalid payer.");

  const { supabase } = await requireAdmin();

  // Resolve wallet — if player is in a pooled group, credit goes there.
  const wallet = group_id
    ? { player_id: null, player_group_id: group_id }
    : await resolveWalletOwner(supabase, player_id!, payment_date);

  const code = await nextCode(supabase, "payments", "payment_code", "PAY");

  const { data: pay, error: payErr } = await supabase
    .from("payments")
    .insert({
      payment_code: code,
      payment_date,
      payer_player_id: player_id,
      payer_group_id: group_id,
      booking_id,
      amount,
      notes: "Marked as paid from booking page",
    })
    .select("id")
    .single();

  if (payErr || !pay?.id)
    return actionErr(payErr?.message ?? "Could not record payment.");

  await supabase.from("ledger_entries").insert({
    entry_date: payment_date,
    player_id: wallet.player_id,
    player_group_id: wallet.player_group_id,
    source_type: "payment",
    source_id: pay.id,
    description: `Payment ${code} (booking)`,
    debit_amount: 0,
    credit_amount: amount,
  });
  revalidateClubFundCash();

  revalidatePath(`/admin/bookings/${booking_id}`);
  revalidatePath("/admin/payments");
  revalidatePath("/admin");
  revalidatePath("/admin/funds");
  return actionOk(`Recorded ${formatMoney(amount)} — ${code}.`);
}

const RSVP_CYCLE: ResponseStatus[] = [
  "no_response",
  "going",
  "waitlist",
  "not_going",
];

/** Tap-to-cycle RSVP on the live roster. */
export async function cycleResponse(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const booking_id = String(formData.get("booking_id"));
  const player_id = String(formData.get("player_id"));
  const { supabase, user } = await requireAdmin();
  const [{ data: existingRow }, { data: player }, { data: booking }] =
    await Promise.all([
      supabase
        .from("booking_attendance")
        .select("*")
        .eq("booking_id", booking_id)
        .eq("player_id", player_id)
        .maybeSingle(),
      supabase.from("players").select("name").eq("id", player_id).single(),
      supabase.from("bookings").select("booking_code").eq("id", booking_id).single(),
    ]);
  const existing = existingRow as {
    response_status?: string;
    waitlisted_at?: string | null;
  } | null;
  const current = (existing?.response_status as ResponseStatus) ?? "no_response";
  const idx = RSVP_CYCLE.indexOf(
    current === "maybe" ? "no_response" : current,
  );
  const next = RSVP_CYCLE[(idx < 0 ? 0 : idx + 1) % RSVP_CYCLE.length];
  const saved = await upsertAttendanceRsvp(supabase, {
    booking_id,
    player_id,
    response_status: next,
    prevStatus: current,
    prevWaitlistedAt: existing?.waitlisted_at ?? null,
  });
  if (saved.error) return actionErr(saved.error.message);
  await syncSeatHold(supabase, {
    bookingId: booking_id,
    playerId: player_id,
    nextStatus: next,
    prevStatus: current,
    waived: true,
    bookingCode: booking?.booking_code ?? null,
  });
  await logRsvpChange({
    playerId: player_id,
    bookingId: booking_id,
    playerName: player?.name ?? null,
    bookingCode: booking?.booking_code ?? null,
    from: current,
    to: next,
    actorEmail: user.email ?? null,
    via: "admin",
  });
  if (current === "going" && next !== "going") {
    await admitWaitlistedPlayers(supabase, booking_id);
  }
  revalidatePath(`/admin/bookings/${booking_id}`);
  return actionOk(`${player?.name ?? "Player"} → ${next.replace("_", " ")}`);
}

/** Copy courts, venue, times, and roster into a new session 7 days later. */
export async function duplicateBooking(formData: FormData) {
  const sourceId = String(formData.get("id") || "");
  const { supabase, user } = await requireAdmin();
  const { data: source } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", sourceId)
    .single();
  if (!source) return;
  const play_date = addCalendarDaysYmd(source.play_date, 7);
  const code = await nextCode(supabase, "bookings", "booking_code", "PB");
  const other_fees = Number(source.other_fees ?? 0);
  const duplicateRow: Record<string, unknown> = {
    booking_code: code,
    play_date,
    venue: source.venue,
    booking_reference: null,
    other_fees,
    total_booking_cost: other_fees,
    status: "for_booking",
    notes: source.notes,
    hold_fee: source.hold_fee ?? 200,
  };
  let { data: created, error: duplicateError } = await supabase
    .from("bookings")
    .insert(duplicateRow)
    .select("id")
    .single();
  if (duplicateError && isMissingRelation(duplicateError)) {
    delete duplicateRow.hold_fee;
    const retry = await supabase.from("bookings").insert(duplicateRow).select("id").single();
    created = retry.data;
  }
  if (!created?.id) return;
  const [{ data: courts }, { data: roster }] = await Promise.all([
    supabase.from("booking_courts").select("*").eq("booking_id", sourceId),
    supabase.from("booking_attendance").select("player_id").eq("booking_id", sourceId),
  ]);
  if ((courts ?? []).length > 0) {
    await supabase.from("booking_courts").insert(
      (courts ?? []).map((c) => ({
        booking_id: created.id,
        court_number: c.court_number,
        start_time: c.start_time,
        end_time: c.end_time,
        hours: c.hours,
        rate_per_court_per_hour: c.rate_per_court_per_hour,
        max_players: c.max_players,
      })),
    );
  }
  await seedNewBookingAttendance(supabase, {
    bookingId: created.id as string,
    bookingCode: code,
    sourcePlayerIds: (roster ?? []).map((r) => r.player_id as string),
  });
  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: created.id,
    action: `Duplicated from ${source.booking_code ?? sourceId}`,
    details: `Play date ${play_date}`,
  });
  revalidatePath("/admin/bookings");
  redirect(`/admin/bookings/${created.id}`);
}

/** Move one player's open seat hold onto another game. */
export async function transferSeatHold(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const holdId = String(formData.get("hold_id") || "");
  const destBookingId = String(formData.get("dest_booking_id") || "");
  const { supabase, user } = await requireAdmin();
  const result = await moveOpenSeatHold(supabase, { holdId, destBookingId });
  if (!result.ok) return actionErr(result.error);

  const { move } = result;
  const action = seatHoldMoveSummary(move);
  await logAdminAction(supabase, user, {
    entityType: "player",
    entityId: move.playerId,
    action,
    details: "Manual · admin",
  });
  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: move.sourceBookingId,
    action,
    details: "Manual · admin",
  });
  await logAdminAction(supabase, user, {
    entityType: "booking",
    entityId: move.destBookingId,
    action,
    details: "Manual · admin",
  });
  if (move.clearedFrom) {
    await logRsvpChange({
      playerId: move.playerId,
      bookingId: move.sourceBookingId,
      playerName: move.playerName,
      bookingCode: move.sourceCode,
      from: move.clearedFrom,
      to: "no_response",
      actorEmail: user.email,
      via: "admin",
    });
  }
  revalidatePath(`/admin/bookings/${move.sourceBookingId}`);
  revalidatePath(`/admin/bookings/${move.destBookingId}`);
  revalidatePath(`/admin/players/${move.playerId}`);
  revalidatePath("/admin");
  return actionOk(move.rsvpWarning ? `${action} ${move.rsvpWarning}` : action);
}
