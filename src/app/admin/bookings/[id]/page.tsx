import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import {
  Card,
  PageHeader,
  StatusBadge,
  Badge,
  inputClass,
  buttonClass,
} from "@/components/ui";
import { SubmitButton } from "@/components/SubmitButton";
import { ActionForm } from "@/components/ActionForm";
import { ConfirmButton } from "@/components/ConfirmButton";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { DownloadCsvButton } from "@/components/DownloadCsvButton";
import { ActivityLog } from "@/components/ActivityLog";
import { fetchActivity } from "@/lib/activity-log";
import {
  formatMoney,
  formatDate,
  formatTimeRange,
  SETTLE_TOLERANCE,
  phTodayYmd,
} from "@/lib/format";
import type {
  Booking,
  BookingAttendance,
  BookingCourt,
  BookingShare,
  Player,
  TeamExpense,
} from "@/lib/types";
import { round2 } from "@/lib/ledger";
import { isRsvpLocked } from "@/lib/rsvp-lock";
import { compareWaitlistOrder } from "@/lib/waitlist-order";
import {
  ABSENT_PENALTY,
  inEqualCourtSplit,
  isLateCancelActual,
} from "@/lib/attendance";
import { defaultLateCancelCharge } from "@/lib/seat-hold";
import { holdFeeFromRow, openHoldTotal } from "@/lib/seat-hold-db";
import {
  computeBookingShareRemaining,
  computeClubFundShareRemaining,
} from "@/lib/payment-allocation";
import { BookingForm } from "../BookingForm";
import { BookingExpenseForm } from "../BookingExpenseForm";
import { BookingFundContributionForm } from "../BookingFundContributionForm";
import { createBookingExpense } from "@/app/admin/expenses/actions";
import { chargeGameContribution, voidFundEntry } from "@/app/admin/funds/actions";
import {
  updateBooking,
  setBookingStatus,
  addAttendee,
  addAllActivePlayers,
  setResponse,
  bulkSetResponse,
  markRemainingAbsent,
  generateShares,
  chargeAttendees,
  deleteBooking,
  transferSeatHold,
  markBookingSharePaid,
  removeBookingConfirmation,
  addBookingConfirmations,
  duplicateBooking,
} from "../actions";
import { CourtAddForm } from "../CourtAddForm";
import { CourtRow } from "../CourtRow";
import { CycleRsvpButton } from "@/components/CycleRsvpButton";
import { PlayerDrawerTrigger } from "@/components/PlayerDrawer";
import { LiveCourtSplitPreview } from "@/components/LiveCourtSplitPreview";
import { PlayerListFilter } from "@/components/PlayerListFilter";
import { SearchSelect } from "@/components/SearchSelect";
import type { CourtSplitRow } from "@/lib/court-split-preview";
import { AttendanceConfirmRow } from "@/components/AttendanceConfirmRow";
import {
  BookingActionBar,
  BookingPhoneTabs,
  BookingSection,
} from "@/components/BookingPhoneTabs";
import { listedBookingConfirmations } from "@/lib/booking-confirmation-list";

export const dynamic = "force-dynamic";

export default async function BookingDetail({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const supabase = await createClient();

  const { data: booking } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", id)
    .single();
  if (!booking) notFound();
  const b = booking as Booking;

  const [
    { data: attendance },
    { data: courts },
    { data: shares },
    { data: players },
    { data: balances },
    activityRows,
    { data: linkedExpenses },
    { data: expenseGroups },
    { data: clubFunds },
    { data: gameFundEntries },
  ] = await Promise.all([
    supabase
      .from("booking_attendance")
      .select("*, players(id, name)")
      .eq("booking_id", id),
    supabase
      .from("booking_courts")
      .select("*")
      .eq("booking_id", id)
      .order("created_at"),
    supabase
      .from("booking_shares")
      .select("*, players(id, name)")
      .eq("booking_id", id),
    supabase
      .from("players")
      .select("id, name, active_status")
      .order("name"),
    supabase.from("player_balances").select("*"),
    fetchActivity(supabase, "booking", id),
    supabase
      .from("team_expenses")
      .select(
        "id, expense_code, description, total_cost, status, purchase_date, players:paid_by_player_id(name), player_groups:paid_by_group_id(name)",
      )
      .eq("booking_id", id)
      .order("created_at", { ascending: false }),
    supabase.from("player_groups").select("id, name").order("name"),
    supabase
      .from("club_item_funds")
      .select("id, name")
      .eq("status", "active")
      .order("name"),
    supabase
      .from("club_fund_entries")
      .select("id, fund_id, amount, description, voided, club_item_funds(name)")
      .eq("booking_id", id)
      .eq("kind", "allocate")
      .order("created_at", { ascending: false }),
  ]);

  type GameFundEntryRow = {
    id: string;
    fund_id: string;
    amount: number;
    description: string | null;
    voided: boolean;
    club_item_funds: { name: string } | null;
  };
  const fundEntryList = (gameFundEntries ?? []) as unknown as GameFundEntryRow[];
  const liveFundEntryIds = fundEntryList.filter((e) => !e.voided).map((e) => e.id);
  const { data: clubSharesRaw } =
    liveFundEntryIds.length > 0
      ? await supabase
          .from("club_fund_shares")
          .select("id, player_id, amount_owed, fund_entry_id, players(name)")
          .in("fund_entry_id", liveFundEntryIds)
      : { data: [] as never[] };

  type ClubShareRow = {
    id: string;
    player_id: string;
    amount_owed: number;
    fund_entry_id: string;
    players: { name: string } | null;
  };
  const clubShareList = (clubSharesRaw ?? []) as unknown as ClubShareRow[];

  const roster = (attendance ?? []) as (BookingAttendance & {
    players: Pick<Player, "id" | "name">;
  })[];
  const waitlistQueue = roster
    .filter((r) => r.response_status === "waitlist")
    .sort(compareWaitlistOrder);
  const waitlistNumber = new Map(
    waitlistQueue.map((r, i) => [r.id, i + 1]),
  );
  const previousRsvp = roster
    .filter(
      (r) =>
        r.previous_response_status === "going" ||
        r.previous_response_status === "waitlist",
    )
    .sort((a, c) => {
      if (a.previous_response_status !== c.previous_response_status) {
        return a.previous_response_status === "going" ? -1 : 1;
      }
      const at = a.previous_waitlisted_at ?? a.created_at;
      const ct = c.previous_waitlisted_at ?? c.created_at;
      return at.localeCompare(ct);
    });
  const openHolds = await openHoldTotal(supabase, id);
  const { data: moveBookingRows } = await supabase
    .from("bookings")
    .select("id, booking_code, play_date, status")
    .in("status", ["for_booking", "booked", "played"])
    .neq("id", id)
    .order("play_date", { ascending: false })
    .limit(80);
  const moveTargets = ((moveBookingRows ?? []) as {
    id: string;
    booking_code: string | null;
    play_date: string;
    status: string;
  }[]).map((row) => ({
    id: row.id,
    label: `${row.booking_code ?? "Game"} · ${formatDate(row.play_date)} · ${
      row.status === "for_booking"
        ? "For booking"
        : row.status === "booked"
          ? "Booked"
          : "Played"
    }`,
  }));
  const { data: openHoldRows } = await supabase
    .from("seat_holds")
    .select("id, amount, players(name)")
    .eq("booking_id", id)
    .eq("status", "open")
    .order("created_at");
  const openHoldList = ((openHoldRows ?? []) as unknown as {
    id: string;
    amount: number;
    players: { name: string } | { name: string }[] | null;
  }[]).map((row) => ({
    id: row.id,
    amount: Number(row.amount),
    name: (Array.isArray(row.players) ? row.players[0] : row.players)?.name ?? "Player",
  }));
  const perSeatDefault = defaultLateCancelCharge(
    Number(b.total_booking_cost),
    roster.filter((r) => inEqualCourtSplit(r)).length,
  );
  const holdFee = holdFeeFromRow(b);
  const rosterIds = new Set(roster.map((r) => r.player_id));
  const availablePlayers = ((players ?? []) as Player[]).filter(
    (p) => !rosterIds.has(p.id) && p.active_status !== "archived",
  );
  const confirmationUrls = listedBookingConfirmations(
    b.confirmation_urls,
    b.confirmation_url,
  );
  const courtList = (courts ?? []) as BookingCourt[];
  const rsvpLocked = isRsvpLocked(b.play_date, courtList, b.start_time);
  const totalMaxPlayers = courtList.every((c) => c.max_players === 0)
    ? 0
    : courtList.reduce((s, c) => s + c.max_players, 0);

  const shareList = (shares ?? []) as (BookingShare & {
    players: Pick<Player, "id" | "name"> | null;
  })[];
  const shareByPlayer = new Map(shareList.map((s) => [s.player_id, s]));
  const shareCountByPlayer = new Map<string | null, number>();
  for (const s of shareList) {
    shareCountByPlayer.set(
      s.player_id,
      (shareCountByPlayer.get(s.player_id) ?? 0) + 1,
    );
  }
  const hasDuplicateShares = [...shareCountByPlayer.values()].some(
    (n) => n > 1,
  );
  const balMap = new Map(
    (balances ?? []).map((x) => [x.player_id as string, Number(x.balance)]),
  );
  const chargeNames = roster
    .filter((r) => inEqualCourtSplit(r))
    .map((r) => r.players?.name ?? "Player");
  const splitPreviewRows: CourtSplitRow[] = roster.map((r) => {
    const existing = shareByPlayer.get(r.player_id);
    const isAbsent = r.actual_status === "absent";
    const isLateCancel = isLateCancelActual(r.actual_status);
    const isPenalty = isAbsent || isLateCancel;
    const savedOverride = existing?.override_share_amount;
    const override =
      savedOverride != null
        ? Number(savedOverride)
        : isAbsent
          ? ABSENT_PENALTY
          : isLateCancel && perSeatDefault > 0
            ? perSeatDefault
            : null;
    return {
      playerId: r.player_id,
      name: r.players?.name ?? "Player",
      absent: isAbsent,
      lateCancel: isLateCancel,
      included: existing != null || isPenalty || inEqualCourtSplit(r),
      units: Number(existing?.share_units ?? (isPenalty ? 0 : 1)),
      override,
    };
  });

  const totalShared = round2(
    shareList.reduce((s, x) => s + Number(x.amount_owed), 0),
  );

  // How much of each share has actually been settled. A share is settled by
  // *either* an explicit payment *or* by credit auto-applied from the player's
  // wallet (e.g. a player who carried a credit balance into this booking). We
  // reuse the same FIFO open-charge engine as the player ledger so the booking
  // figures reconcile exactly with what each player still owes.
  // share_id → still-open amount (absent ⇒ fully settled). Accounts for both
  // explicit payments AND credit auto-applied from the player's wallet.
  const remainingByShare = await computeBookingShareRemaining(
    supabase,
    shareList.map((s) => ({
      id: s.id,
      booking_id: b.id,
      player_id: s.player_id,
    })),
    new Map([[b.id, b.play_date]]),
    phTodayYmd(),
  );
  const remainingByClubShare = await computeClubFundShareRemaining(
    supabase,
    clubShareList.map((s) => s.id),
  );
  const shareRemaining = (shareId: string, amount: number) => {
    const r = remainingByShare.get(shareId);
    return r === undefined ? 0 : Math.min(amount, Math.max(0, r));
  };
  const shareSettled = (shareId: string, amount: number) =>
    round2(amount - shareRemaining(shareId, amount));
  const clubShareRemaining = (shareId: string, amount: number) => {
    const r = remainingByClubShare.get(shareId);
    return r === undefined ? 0 : Math.min(amount, Math.max(0, r));
  };
  const clubShareSettled = (shareId: string, amount: number) =>
    round2(amount - clubShareRemaining(shareId, amount));

  const paid = round2(
    shareList.reduce(
      (s, x) => s + shareSettled(x.id, Number(x.amount_owed)),
      0,
    ),
  );
  const today = phTodayYmd();
  const billable = b.status === "booked" || b.status === "played";
  // Show attendance confirmation for played bookings OR booked games whose
  // date has already passed (no need to manually mark as Played first).
  const isPostGame =
    b.status === "played" ||
    (b.status === "booked" && b.play_date < today);
  // Outstanding is what players still owe = charged shares − settled, so it
  // reconciles exactly with the per-player table below (and player balances),
  // instead of the raw court cost which can differ by a few centavos.
  const rawOutstanding = billable ? round2(totalShared - paid) : 0;
  const outstanding =
    Math.abs(rawOutstanding) < SETTLE_TOLERANCE ? 0 : rawOutstanding;
  type ReconLine = {
    key: string;
    name: string;
    kind: "player" | "group";
    charged: number;
    paid: number;
    clubCharged: number;
    clubPaid: number;
    shareCount: number;
  };
  const reconMap = new Map<string, ReconLine>();
  const ensureLine = (key: string, name: string, kind: "player" | "group") => {
    let line = reconMap.get(key);
    if (!line) {
      line = {
        key,
        name,
        kind,
        charged: 0,
        paid: 0,
        clubCharged: 0,
        clubPaid: 0,
        shareCount: 0,
      };
      reconMap.set(key, line);
    }
    return line;
  };
  for (const s of shareList) {
    if (!s.player_id) continue;
    const line = ensureLine(
      `p:${s.player_id}`,
      s.players?.name ?? "Unknown player",
      "player",
    );
    const amount = Number(s.amount_owed);
    line.charged += amount;
    line.paid += shareSettled(s.id, amount);
    line.shareCount += 1;
  }
  for (const s of clubShareList) {
    const line = ensureLine(
      `p:${s.player_id}`,
      s.players?.name ?? "Unknown player",
      "player",
    );
    const amount = Number(s.amount_owed);
    line.clubCharged += amount;
    line.clubPaid += clubShareSettled(s.id, amount);
  }
  const reconLines = [...reconMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const hasClubShares = clubShareList.length > 0;
  const clubChargedTotal = round2(
    clubShareList.reduce((s, x) => s + Number(x.amount_owed), 0),
  );
  const clubPaidTotal = round2(
    clubShareList.reduce(
      (s, x) => s + clubShareSettled(x.id, Number(x.amount_owed)),
      0,
    ),
  );
  const clubByEntry = new Map<
    string,
    { billed: number; collected: number; unpaid: number }
  >();
  for (const s of clubShareList) {
    const amount = Number(s.amount_owed);
    const collected = clubShareSettled(s.id, amount);
    const cur = clubByEntry.get(s.fund_entry_id) ?? {
      billed: 0,
      collected: 0,
      unpaid: 0,
    };
    cur.billed = round2(cur.billed + amount);
    cur.collected = round2(cur.collected + collected);
    cur.unpaid = round2(cur.unpaid + (amount - collected));
    clubByEntry.set(s.fund_entry_id, cur);
  }

  return (
    <div className="pb-20 md:pb-20">
      <PageHeader
        title={`${b.booking_code ?? "Booking"}`}
        description={`${formatDate(b.play_date)}${
          b.start_time ? ` · ${formatTimeRange(b.start_time, b.end_time)}` : ""
        }${b.venue ? ` · ${b.venue}` : ""}${
          b.court_number ? ` · ${b.court_number}` : ""
        }${b.booking_reference ? ` · Ref ${b.booking_reference}` : ""}`}
        action={
          <div className="flex flex-wrap gap-2">
            <Link href={`/admin/bookings/${b.id}/print`} className={buttonClass("secondary")}>
              Print sheet
            </Link>
            <form action={duplicateBooking}>
              <input type="hidden" name="id" value={b.id} />
              <button type="submit" className={buttonClass("secondary")}>
                Duplicate session
              </button>
            </form>
            <Link href="/admin/bookings" className={buttonClass("ghost")}>
              ← All bookings
            </Link>
          </div>
        }
      />

      <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
        <p className="text-sm font-semibold text-emerald-800">
          Booking confirmation{confirmationUrls.length > 1 ? "s" : ""}
        </p>
        <p className="mt-0.5 text-xs text-emerald-700">
          Upload the venue receipt here. You can add more than one, and remove
          each screenshot on its own.
        </p>
        {confirmationUrls.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {confirmationUrls.map((url, i) => (
              <li
                key={`${url}-${i}`}
                className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg bg-white p-2 ring-1 ring-emerald-200"
              >
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shrink-0"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={url}
                    alt={`Booking confirmation screenshot ${i + 1}`}
                    className="h-16 w-16 rounded-md object-cover ring-1 ring-emerald-200"
                  />
                </a>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-slate-800">
                    Screenshot {i + 1}
                  </p>
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-medium text-emerald-700 hover:underline"
                  >
                    View full image
                  </a>
                </div>
                <ConfirmButton
                  action={removeBookingConfirmation}
                  message={`Remove screenshot ${i + 1}? The other screenshots on this booking stay.`}
                  variant="danger"
                  hidden={{ booking_id: b.id, url, index: String(i) }}
                  pendingLabel="Removing…"
                  className="shrink-0"
                >
                  Remove
                </ConfirmButton>
              </li>
            ))}
          </ul>
        ) : null}
        <ActionForm
          action={addBookingConfirmations}
          className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
          pendingLabel="Uploading…"
          hidden={<input type="hidden" name="booking_id" value={b.id} />}
        >
          <input
            name="confirmation_screenshot"
            type="file"
            accept="image/*"
            multiple
            required
            className="w-full rounded-lg border border-emerald-200 bg-white px-3 py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-emerald-100 file:px-3 file:py-1 file:text-sm file:font-medium file:text-emerald-800"
          />
          <SubmitButton className="shrink-0" pendingLabel="Uploading…">
            Upload
          </SubmitButton>
        </ActionForm>
      </div>

      <div className="mb-5 grid gap-3 sm:grid-cols-4">
        <Card className="p-4">
          <p className="text-xs uppercase tracking-wide text-slate-500">
            Total cost
          </p>
          <p className="mt-1 text-xl font-semibold text-slate-900">
            {formatMoney(b.total_booking_cost)}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {b.courts_booked} court × {b.hours} hr ×{" "}
            {formatMoney(b.rate_per_court_per_hour)}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs uppercase tracking-wide text-slate-500">
            Shares assigned
          </p>
          <p className="mt-1 text-xl font-semibold text-slate-900">
            {formatMoney(totalShared)}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {Math.abs(totalShared - Number(b.total_booking_cost)) <
            SETTLE_TOLERANCE
              ? "Fully allocated"
              : `${formatMoney(Number(b.total_booking_cost) - totalShared)} unallocated`}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs uppercase tracking-wide text-slate-500">Paid</p>
          <p className="mt-1 text-xl font-semibold text-emerald-600">
            {formatMoney(paid)}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs uppercase tracking-wide text-slate-500">
            Outstanding
          </p>
          <p
            className={`mt-1 text-xl font-semibold ${
              outstanding >= SETTLE_TOLERANCE ? "text-rose-600" : "text-slate-900"
            }`}
          >
            {billable ? formatMoney(outstanding) : "—"}
          </p>
          {!billable ? (
            <p className="mt-1 text-xs text-slate-400">
              {b.status === "refunded" ? "Refunded — not collectible" : "Not collectible"}
            </p>
          ) : null}
        </Card>
      </div>

      <BookingPhoneTabs>
      <BookingSection tab="roster">
      {holdFee != null ? (
        <Card className="mb-5 p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-800">Hold fund</h2>
              <p className="mt-1 text-xs text-slate-500">
                Credit set aside for this game. It is not cash in the bank.
                After the game it goes toward each player&apos;s share, or it
                returns to their credit.
              </p>
            </div>
            <p className="text-xl font-semibold text-emerald-700">
              {formatMoney(openHolds ?? 0)}
            </p>
          </div>
          <p className="mt-2 text-sm text-slate-600">
            Hold fee {formatMoney(holdFee)} per Going or waitlist player.
            Marking Booked needs this fee, and a hold already taken for each
            player who is Going or on the waitlist, unless the hold was waived.
          </p>
          {openHoldList.length > 0 ? (
            <ul className="mt-3 divide-y divide-slate-100 text-sm">
              {openHoldList.map((row) => (
                <li key={row.id} className="py-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium text-slate-800">{row.name}</span>
                    <span className="text-slate-600">{formatMoney(row.amount)}</span>
                  </div>
                  {moveTargets.length > 0 ? (
                    <ActionForm
                      action={transferSeatHold}
                      className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end"
                      pendingLabel="Moving…"
                      hidden={<input type="hidden" name="hold_id" value={row.id} />}
                    >
                      <label className="block min-w-0 flex-1 text-xs text-slate-500">
                        Move this hold to
                        <select
                          name="dest_booking_id"
                          required
                          defaultValue=""
                          className={`${inputClass} mt-1`}
                        >
                          <option value="" disabled>
                            Choose a game
                          </option>
                          {moveTargets.map((target) => (
                            <option key={target.id} value={target.id}>
                              {target.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <ConfirmSubmit
                        message={`Move ${row.name}'s ${formatMoney(row.amount)} hold to the game you picked? If that game already charged them, the hold is applied to their share. Their Going or waitlist spot on this game is cleared.`}
                        variant="secondary"
                        pendingLabel="Moving…"
                      >
                        Move hold
                      </ConfirmSubmit>
                    </ActionForm>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-slate-500">No open holds on this game yet.</p>
          )}
        </Card>
      ) : null}

      {previousRsvp.length > 0 ? (
        <Card className="mb-5 p-4">
          <h2 className="text-sm font-semibold text-slate-700">Previous RSVP</h2>
          <p className="mt-1 text-xs text-slate-500">
            The Going list and waitlist from before the reset, in the same order. A reminder only. Players still need to answer again.
          </p>
          <ul className="mt-3 divide-y divide-slate-100 text-sm">
            {previousRsvp.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 py-2">
                <span className="font-medium text-slate-800">{r.players?.name}</span>
                <span className="text-slate-500">
                  {r.previous_response_status === "waitlist"
                    ? `Waitlist ${previousRsvp.filter((row) => row.previous_response_status === "waitlist").findIndex((row) => row.id === r.id) + 1}`
                    : "Going"}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      </BookingSection>

      <BookingSection tab="edit">
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <StatusBadge status={b.status} />
        {(["for_booking", "booked", "played", "cancelled", "refunded"] as const)
          .filter((s) => s !== b.status)
          .map((s) => {
            const label: Record<string, string> = {
              for_booking: "For Booking",
              booked: "Booked",
              played: "Played",
              cancelled: "Cancelled",
              refunded: "Refunded",
            };
            return (
              <ActionForm
                key={s}
                action={setBookingStatus}
                className="inline"
                pendingLabel={`Marking ${label[s]}…`}
                hidden={
                  <>
                    <input type="hidden" name="id" value={b.id} />
                    <input type="hidden" name="status" value={s} />
                  </>
                }
              >
                <SubmitButton variant="secondary" pendingLabel="…">
                  Mark {label[s]}
                </SubmitButton>
              </ActionForm>
            );
          })}
      </div>
      </BookingSection>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">

          {/* ── Courts ── */}
          <BookingSection tab="money">
          <Card id="add-court" className="scroll-mt-28">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-700">Courts</h2>
                {totalMaxPlayers > 0 ? (
                  <p className="mt-0.5 text-xs text-slate-400">
                    Max {totalMaxPlayers} player{totalMaxPlayers === 1 ? "" : "s"} total
                  </p>
                ) : courtList.length > 0 ? (
                  <p className="mt-0.5 text-xs text-slate-400">Unlimited capacity</p>
                ) : null}
              </div>
            </div>
            <div className="p-4 space-y-4">
              {courtList.length === 0 ? (
                <p className="text-sm text-slate-400">
                  No courts added yet. Add courts below — at least one is required before generating shares.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="stack-cards w-full min-w-[560px] text-sm">
                    <thead>
                      <tr className="text-left text-xs uppercase tracking-wide text-slate-500 border-b border-slate-200">
                        <th className="py-2 font-medium">Court #</th>
                        <th className="py-2 font-medium">Start</th>
                        <th className="py-2 font-medium">End</th>
                        <th className="py-2 text-right font-medium">Hours</th>
                        <th className="py-2 text-right font-medium">Rate / hr</th>
                        <th className="py-2 text-right font-medium">Max players</th>
                        <th className="py-2 text-right font-medium">Subtotal</th>
                        <th className="py-2" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {courtList.map((c) => (
                        <CourtRow key={c.id} court={c} />
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-slate-200 font-semibold">
                        <td data-label="" className="py-2 text-slate-700" colSpan={6}>Total court cost</td>
                        <td data-label="Subtotal" className="py-2 text-right text-slate-700">
                          {formatMoney(courtList.reduce((s, c) => s + c.hours * c.rate_per_court_per_hour, 0))}
                        </td>
                        <td />
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              <CourtAddForm bookingId={b.id} />
            </div>
          </Card>
          </BookingSection>

          {/* ── Roster & Attendance (merged) ── */}
          <BookingSection tab="roster">
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-700">
                  Roster &amp; Attendance
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  {b.status === "played"
                    ? "Post-game — confirm who actually attended"
                    : "Pre-game — manage RSVPs"}
                  {rsvpLocked
                    ? " · Going players within 24h of game time are committed and charged by default"
                    : ""}
                </p>
              </div>
              <span className="text-xs text-slate-400">
                {roster.length} player{roster.length === 1 ? "" : "s"}
              </span>
            </div>

            {roster.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2">
                <DownloadCsvButton
                  filename={`${b.booking_code ?? "roster"}-rsvp.csv`}
                  label="Export roster CSV"
                  rows={[
                    ["Name", "RSVP", "Attendance"],
                    ...roster.map((r) => [
                      r.players?.name ?? "",
                      r.response_status,
                      r.actual_status ?? "",
                    ]),
                  ]}
                />
                {isPostGame ? (
                  <ActionForm
                    action={markRemainingAbsent}
                    pendingLabel="Marking remaining absent…"
                    hidden={
                      <input type="hidden" name="booking_id" value={b.id} />
                    }
                  >
                    <SubmitButton variant="secondary" pendingLabel="…">
                      Mark remaining Absent
                    </SubmitButton>
                  </ActionForm>
                ) : (
                  <ActionForm
                    id="bulk-rsvp"
                    action={bulkSetResponse}
                    className="flex flex-wrap items-center gap-2"
                    pendingLabel="Updating selected…"
                    hidden={
                      <input type="hidden" name="booking_id" value={b.id} />
                    }
                  >
                    <select
                      name="response_status"
                      className="min-h-11 rounded-md border border-slate-300 px-2 py-1 text-sm"
                      defaultValue="going"
                    >
                      <option value="going">Going</option>
                      <option value="not_going">Not going</option>
                      <option value="no_response">No response</option>
                      <option value="waitlist">Waitlist</option>
                    </select>
                    <SubmitButton variant="secondary" pendingLabel="…">
                      Apply to selected
                    </SubmitButton>
                  </ActionForm>
                )}
              </div>
            ) : null}

            <div className="p-4">
              {roster.length === 0 ? (
                <p className="mb-4 text-sm text-slate-400">
                  No players added yet. Use the form below or let them RSVP
                  via their portal.
                </p>
              ) : isPostGame ? (
                /* ── POST-GAME: attendance confirmation ── */
                <PlayerListFilter placeholder="Search this roster…">
                <div className="mb-4 max-h-[28rem] space-y-1.5 overflow-y-auto">
                  {[...roster]
                    .sort((a, b) => {
                      const rsvpRank = (r: typeof a) => {
                        if (r.response_status === "going") return 0;
                        if (r.response_status === "waitlist") return 1;
                        if (r.response_status === "not_going") return 2;
                        return 3;
                      };
                      const dr = rsvpRank(a) - rsvpRank(b);
                      if (dr !== 0) return dr;
                      if (a.response_status === "waitlist") {
                        return compareWaitlistOrder(a, b);
                      }
                      return (a.players?.name ?? "").localeCompare(b.players?.name ?? "");
                    })
                    .map((r) => (
                      <AttendanceConfirmRow
                        key={r.id}
                        bookingId={b.id}
                        playerId={r.player_id}
                        playerName={r.players?.name ?? "Player"}
                        responseStatus={r.response_status}
                        savedStatus={r.actual_status}
                        showCommitted={rsvpLocked && r.response_status === "going"}
                      />
                    ))}
                  <p className="pt-1 text-xs text-slate-400">
                    Tap a status to save it. RSVP stays as-is (including locked
                    Going). Attendance is what you charge. Late cancel is not a
                    court seat; a waitlisted player who played should be
                    Attended. Add a penalty with Override ₱ on Booking shares.
                  </p>
                </div>
                </PlayerListFilter>
              ) : (
                /* ── PRE-GAME: RSVP management ── */
                <PlayerListFilter placeholder="Search this roster…">
                <ul className="mb-4 max-h-[28rem] space-y-2 overflow-y-auto">
                  {[...roster]
                    .sort((a, b) => {
                      // Going, then waitlist in FCFS join order, then not going, then no response
                      const rsvpRank = (r: typeof a) => {
                        if (r.response_status === "going") return 0;
                        if (r.response_status === "waitlist") return 1;
                        if (r.response_status === "not_going") return 2;
                        return 3; // no_response / leftover maybe last
                      };
                      const dr = rsvpRank(a) - rsvpRank(b);
                      if (dr !== 0) return dr;
                      if (a.response_status === "waitlist") {
                        return compareWaitlistOrder(a, b);
                      }
                      return (a.players?.name ?? "").localeCompare(b.players?.name ?? "");
                    })
                    .map((r) => (
                    <li
                      key={r.id}
                      data-player-name={r.players?.name ?? "Player"}
                      className="flex flex-col gap-2 rounded-lg bg-slate-50 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
                    >
                      <label className="flex min-w-0 items-center gap-2 font-medium text-slate-700">
                        <input
                          type="checkbox"
                          form="bulk-rsvp"
                          name="player_ids"
                          value={r.player_id}
                          className="h-5 w-5 shrink-0 rounded border-slate-300"
                        />
                        <PlayerDrawerTrigger
                          payload={{
                            name: r.players?.name ?? "Player",
                            playerHref: `/admin/players/${r.player_id}`,
                            rsvp: r.response_status,
                            attendance: r.actual_status,
                            balanceLabel:
                              (balMap.get(r.player_id) ?? 0) >= SETTLE_TOLERANCE
                                ? `${formatMoney(balMap.get(r.player_id) ?? 0)} owed`
                                : null,
                          }}
                        >
                          {r.players?.name}
                        </PlayerDrawerTrigger>
                      </label>
                      <div className="flex flex-wrap items-center gap-2">
                        {rsvpLocked && r.response_status === "going" ? (
                          <Badge tone="warning">Committed</Badge>
                        ) : null}
                        <StatusBadge status={r.response_status} />
                        {r.response_status === "waitlist" ? (
                          <span className="text-xs font-medium text-amber-800">
                            #{waitlistNumber.get(r.id)}
                          </span>
                        ) : null}
                        <CycleRsvpButton
                          bookingId={b.id}
                          playerId={r.player_id}
                          current={r.response_status}
                        />
                        {r.actual_status ? (
                          <StatusBadge status={r.actual_status} />
                        ) : null}
                        <ActionForm
                          action={setResponse}
                          className="flex gap-1"
                          pendingLabel="Updating…"
                          hidden={
                            <>
                              <input type="hidden" name="booking_id" value={b.id} />
                              <input type="hidden" name="player_id" value={r.player_id} />
                            </>
                          }
                        >
                          <select
                            name="response_status"
                            defaultValue={r.response_status}
                            className="min-h-11 rounded-md border border-slate-300 px-2 py-1 text-sm"
                          >
                            <option value="going">Going</option>
                            <option value="waitlist">Waitlist</option>
                            <option value="not_going">Not going</option>
                            <option value="no_response">No response</option>
                          </select>
                          <SubmitButton variant="ghost" pendingLabel="…">
                            Set
                          </SubmitButton>
                        </ActionForm>
                      </div>
                    </li>
                  ))}
                </ul>
                </PlayerListFilter>
              )}

              {/* Add player (always shown) */}
              <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                <ActionForm
                  action={addAttendee}
                  className="flex-1"
                  pendingLabel="Adding player…"
                  hidden={<input type="hidden" name="booking_id" value={b.id} />}
                >
                  <div className="flex gap-2">
                    <SearchSelect
                      name="player_id"
                      required
                      placeholder="Add player to roster…"
                      className="min-w-0 flex-1"
                      options={availablePlayers.map((p) => ({
                        value: p.id,
                        label: p.name,
                      }))}
                    />
                    <SubmitButton variant="secondary" pendingLabel="Adding…">
                      Add
                    </SubmitButton>
                  </div>
                </ActionForm>
                {availablePlayers.length > 0 ? (
                  <ActionForm
                    action={addAllActivePlayers}
                    pendingLabel="Adding all players…"
                    hidden={<input type="hidden" name="booking_id" value={b.id} />}
                  >
                    <SubmitButton variant="ghost" pendingLabel="Adding…">
                      + Add all active players
                    </SubmitButton>
                  </ActionForm>
                ) : null}
              </div>
            </div>
          </Card>
          </BookingSection>

          <BookingSection tab="money" className="space-y-5">
          <Card>
            <div className="border-b border-slate-100 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-700">
                Club item contribution
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Optional. Charge Going/attended a set amount toward a pot
                (pickleballs). Who paid is tracked with court fees under Player
                shares &amp; payments. The pot only grows when they actually
                pay.
              </p>
            </div>
            {fundEntryList.length > 0 ? (
              <ul className="divide-y divide-slate-100">
                {fundEntryList.map((row) => {
                  const cash = clubByEntry.get(row.id);
                  return (
                  <li
                    key={row.id}
                    className={`flex items-center justify-between gap-3 px-4 py-3 ${
                      row.voided ? "opacity-50" : ""
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900">
                        {row.club_item_funds?.name ?? "Club item"}
                        {row.voided ? " · voided" : ""}
                      </p>
                      <p className="text-xs text-slate-400">
                        {row.description ?? "Game contribution"}
                      </p>
                      {!row.voided && cash ? (
                        <p className="mt-1 text-xs text-slate-500">
                          Charged {formatMoney(cash.billed)} · collected{" "}
                          <span className="font-medium text-emerald-700">
                            {formatMoney(cash.collected)}
                          </span>
                          {cash.unpaid >= SETTLE_TOLERANCE ? (
                            <>
                              {" "}
                              ·{" "}
                              <span className="font-medium text-rose-700">
                                {formatMoney(cash.unpaid)} unpaid
                              </span>
                            </>
                          ) : (
                            " · all paid"
                          )}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <p className="font-semibold text-slate-900">
                        {formatMoney(row.amount)}
                      </p>
                      {!row.voided ? (
                        <ConfirmButton
                          action={voidFundEntry}
                          message="Void this contribution? Player charges will be reversed. Collected cash in the pot will drop."
                          variant="ghost"
                          pendingLabel="Voiding…"
                          hidden={{ id: row.id, fund_id: row.fund_id }}
                        >
                          Void
                        </ConfirmButton>
                      ) : null}
                    </div>
                  </li>
                  );
                })}
              </ul>
            ) : (
              <p className="px-4 py-3 text-sm text-slate-400">
                No club item contribution on this game yet.
              </p>
            )}
            <div className="border-t border-slate-100 p-4">
              <ActionForm
                action={chargeGameContribution}
                pendingLabel="Charging…"
              >
                <BookingFundContributionForm
                  bookingId={b.id}
                  funds={(clubFunds ?? []) as { id: string; name: string }[]}
                  playerCount={chargeNames.length}
                />
              </ActionForm>
            </div>
          </Card>

          <Card>
            <div className="border-b border-slate-100 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-700">
                Session extras (team expenses)
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                One-off extras for this game that you split now (water, etc.).
                For balls you buy in bulk, use Club item contribution above,
                then record the shop purchase under Club items.
              </p>
            </div>
            {(linkedExpenses ?? []).length > 0 ? (
              <ul className="divide-y divide-slate-100">
                {(
                  (linkedExpenses ?? []) as unknown as (Pick<
                    TeamExpense,
                    "id" | "expense_code" | "description" | "total_cost" | "status"
                  > & {
                    players: { name: string } | null;
                    player_groups: { name: string } | null;
                  })[]
                ).map((ex) => (
                  <li key={ex.id}>
                    <Link
                      href={`/admin/expenses/${ex.id}`}
                      className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-slate-50"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-slate-900">
                          {ex.description}
                          {ex.status === "reversed" ? (
                            <Badge tone="neutral">Reversed</Badge>
                          ) : null}
                        </p>
                        <p className="text-xs text-slate-400">
                          {ex.expense_code} · paid by{" "}
                          {ex.players?.name ?? ex.player_groups?.name ?? "—"}
                        </p>
                      </div>
                      <p className="font-semibold text-slate-900">
                        {formatMoney(ex.total_cost)}
                      </p>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-3 text-sm text-slate-400">
                No extras on this session yet.
              </p>
            )}
            <div className="border-t border-slate-100 p-4">
              <ActionForm
                action={createBookingExpense}
                pendingLabel="Adding extra…"
              >
                <BookingExpenseForm
                  bookingId={b.id}
                  players={((players ?? []) as Player[])
                    .filter((p) => p.active_status !== "archived")
                    .map((p) => ({ id: p.id, name: p.name }))}
                  groups={(expenseGroups ?? []) as { id: string; name: string }[]}
                />
              </ActionForm>
            </div>
          </Card>

          {/* Generate shares */}
          {roster.length > 0 ? (
            <Card>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
                <h2 className="text-sm font-semibold text-slate-700">
                  Booking shares
                </h2>
                <ConfirmButton
                  action={chargeAttendees}
                  message="Split the court across Attended and Guest (or Going if attendance is not set)? Every absent player is charged ₱100, even if Override ₱ says something else. That amount comes out of the court cost first. Late cancel is still one seat on top. Existing shares are replaced."
                  variant="secondary"
                  hidden={{ booking_id: b.id }}
                  pendingLabel="Charging…"
                >
                  ⚡ Charge everyone who attended
                </ConfirmButton>
              </div>
              <LiveCourtSplitPreview
                formId={`booking-shares-${b.id}`}
                totalCost={Number(b.total_booking_cost)}
                rows={splitPreviewRows}
              />
              <ActionForm
                id={`booking-shares-${b.id}`}
                action={generateShares}
                className="p-4"
                pendingLabel="Generating shares…"
                hidden={<input type="hidden" name="booking_id" value={b.id} />}
              >
                <PlayerListFilter placeholder="Search shares…">
                <div className="max-h-[28rem] overflow-auto">
                  <table className="stack-cards w-full min-w-[560px] text-sm">
                    <thead>
                      <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                        <th className="py-2 font-medium">Include</th>
                        <th className="py-2 font-medium">Player</th>
                        <th className="py-2 font-medium">Units</th>
                        <th className="py-2 font-medium">Override ₱</th>
                        <th className="py-2 text-right font-medium">Current</th>
                        <th className="py-2 text-right font-medium">Wallet</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {[...roster]
                        .sort((a, b) => {
                          const included = (r: typeof a) => {
                            const ex = shareByPlayer.get(r.player_id);
                            return (
                              ex != null ||
                              isLateCancelActual(r.actual_status) ||
                              inEqualCourtSplit(r)
                            );
                          };
                          const ai = included(a) ? 0 : 1;
                          const bi = included(b) ? 0 : 1;
                          if (ai !== bi) return ai - bi;
                          return (a.players?.name ?? "").localeCompare(b.players?.name ?? "");
                        })
                        .map((r) => {
                        const existing = shareByPlayer.get(r.player_id);
                        const isAbsent = r.actual_status === "absent";
                        const isLateCancel = isLateCancelActual(r.actual_status);
                        const isPenalty = isAbsent || isLateCancel;
                        const defaultInclude =
                          existing != null ||
                          isPenalty ||
                          inEqualCourtSplit(r);
                        const bal = balMap.get(r.player_id) ?? 0;
                        const credit =
                          bal <= -SETTLE_TOLERANCE ? Math.abs(bal) : 0;
                        return (
                          <tr key={r.id} data-player-name={r.players?.name ?? "Player"}>
                            <td data-label="Include" className="py-2">
                              <input
                                type="hidden"
                                name="share_player_ids"
                                value={r.player_id}
                              />
                              <input
                                type="checkbox"
                                name={`include-${r.player_id}`}
                                defaultChecked={defaultInclude}
                                className="h-5 w-5 rounded border-slate-300"
                              />
                            </td>
                            <td data-label="Player" data-stack="block" className="py-2 font-medium text-slate-700">
                              {r.players?.name}
                              {isAbsent ? (
                                <span className="ml-2 align-middle">
                                  <Badge tone="warning">Absent</Badge>
                                </span>
                              ) : isLateCancel ? (
                                <span className="ml-2 align-middle">
                                  <Badge tone="warning">Late cancel</Badge>
                                </span>
                              ) : null}
                            </td>
                            <td data-label="Units" className="py-2">
                              <input
                                name={`units-${r.player_id}`}
                                type="number"
                                step="0.5"
                                min="0"
                                defaultValue={
                                  existing?.share_units ?? (isPenalty ? 0 : 1)
                                }
                                className="min-h-11 w-24 rounded-md border border-slate-300 px-2 py-1"
                              />
                            </td>
                            <td data-label="Override ₱" className="py-2">
                              <input
                                name={`override-${r.player_id}`}
                                type="number"
                                step="0.01"
                                min="0"
                                defaultValue={
                                  existing?.override_share_amount ??
                                  (isAbsent
                                    ? ABSENT_PENALTY
                                    : isLateCancel && perSeatDefault > 0
                                      ? perSeatDefault
                                      : "")
                                }
                                placeholder={isPenalty ? "penalty" : "—"}
                                className="min-h-11 w-28 rounded-md border border-slate-300 px-2 py-1"
                              />
                            </td>
                            <td data-label="Current" className="py-2 text-right text-slate-600">
                              {existing
                                ? formatMoney(existing.amount_owed)
                                : "—"}
                            </td>
                            <td data-label="Wallet" className="py-2 text-right">
                              {credit > 0 ? (
                                <Badge tone="credit">
                                  {formatMoney(credit)}
                                </Badge>
                              ) : (
                                <span className="text-slate-300">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                </PlayerListFilter>
                <p className="mt-3 text-xs text-slate-400">
                  Court cost is split by units across Attended and Guest (or
                  Going). Absent players are not seats. Their Override ₱ starts
                  at ₱100 and comes out of the court cost before that split.
                  The split preview follows that Override ₱ as you change it.
                  Late cancel is not a seat either. That Override ₱ starts as
                  one player share and is added on top. Regenerating voids and
                  replaces the previous shares. Open seat holds are applied to
                  the charge, and any leftover returns as credit.
                </p>
                <div className="mt-3">
                  <ConfirmSubmit
                    message="Generate / regenerate shares? This voids and replaces existing shares for this booking."
                    pendingLabel="Generating…"
                  >
                    Generate shares from this roster
                  </ConfirmSubmit>
                </div>
              </ActionForm>
            </Card>
          ) : null}

          {/* Player shares & payments (merged) */}
          <Card>
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-700">
                  Player shares &amp; payments
                </h2>
                {hasClubShares ? (
                  <p className="mt-0.5 text-xs text-slate-400">
                    Court and club item on one row. Paid is actual FIFO
                    settlement, the same as each player&apos;s wallet.
                  </p>
                ) : null}
              </div>
              <Link
                href={`/admin/payments?booking=${b.id}`}
                className={buttonClass("secondary")}
              >
                + Record payment
              </Link>
            </div>
            <div className="p-4">
              {reconLines.length === 0 ? (
                <p className="text-sm text-slate-400">
                  No shares or club item contributions recorded for this booking
                  yet.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="stack-cards w-full min-w-[480px] text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                        <th className="py-2 font-medium">Player</th>
                        <th className="py-2 text-right font-medium">
                          {hasClubShares ? "Court" : "Share"}
                        </th>
                        {hasClubShares ? (
                          <th className="py-2 text-right font-medium">
                            Club item
                          </th>
                        ) : null}
                        <th className="py-2 text-right font-medium">Paid</th>
                        <th className="py-2 text-right font-medium">Balance</th>
                        {b.status === "played" ? (
                          <th className="py-2 font-medium" />
                        ) : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {reconLines.map((line) => {
                        const charged = round2(line.charged + line.clubCharged);
                        const paidAmt = round2(line.paid + line.clubPaid);
                        const bal = round2(charged - paidAmt);
                        const settled = Math.abs(bal) < SETTLE_TOLERANCE;
                        const due = bal >= SETTLE_TOLERANCE;
                        return (
                          <tr key={line.key}>
                            <td data-label="Player" data-stack="block" className="py-2">
                              <span className="font-medium text-slate-700">
                                {line.name}
                              </span>
                              {line.kind === "group" ? (
                                <span className="ml-2 align-middle">
                                  <Badge tone="info">Group</Badge>
                                </span>
                              ) : null}
                              {line.shareCount > 1 ? (
                                <span className="ml-2 align-middle">
                                  <Badge tone="neutral">
                                    {line.shareCount} shares
                                  </Badge>
                                </span>
                              ) : null}
                            </td>
                            <td data-label={hasClubShares ? "Court" : "Share"} className="py-2 text-right text-slate-600">
                              {line.charged > 0
                                ? formatMoney(line.charged)
                                : "—"}
                            </td>
                            {hasClubShares ? (
                              <td data-label="Club item" className="py-2 text-right text-slate-600">
                                {line.clubCharged > 0
                                  ? formatMoney(line.clubCharged)
                                  : "—"}
                              </td>
                            ) : null}
                            <td data-label="Paid" className="py-2 text-right text-emerald-600">
                              {paidAmt > 0 ? formatMoney(paidAmt) : "—"}
                            </td>
                            <td
                              data-label="Balance"
                              className={`py-2 text-right font-medium ${
                                settled
                                  ? "text-slate-400"
                                  : bal > 0
                                    ? "text-rose-600"
                                    : "text-emerald-600"
                              }`}
                            >
                              {settled
                                ? "Settled"
                                : bal > 0
                                  ? `${formatMoney(bal)} due`
                                  : `${formatMoney(Math.abs(bal))} over`}
                            </td>
                            {b.status === "played" ? (
                              <td data-label="Pay" className="py-1 pl-3 text-right">
                                {due ? (
                                  <ConfirmButton
                                    action={markBookingSharePaid}
                                    message={`Record ${formatMoney(bal)} payment from ${line.name} for this booking?`}
                                    variant="secondary"
                                    hidden={{
                                      booking_id: b.id,
                                      payer: line.key,
                                      amount: bal.toFixed(2),
                                    }}
                                    pendingLabel="Recording…"
                                  >
                                    Mark paid
                                  </ConfirmButton>
                                ) : null}
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-slate-200 text-sm font-semibold text-slate-700">
                        <td data-label="" className="py-2">Total</td>
                        <td data-label={hasClubShares ? "Court" : "Share"} className="py-2 text-right">
                          {formatMoney(totalShared)}
                        </td>
                        {hasClubShares ? (
                          <td data-label="Club item" className="py-2 text-right">
                            {formatMoney(clubChargedTotal)}
                          </td>
                        ) : null}
                        <td data-label="Paid" className="py-2 text-right text-emerald-700">
                          {formatMoney(round2(paid + clubPaidTotal))}
                        </td>
                        <td data-label="Balance" className="py-2 text-right">
                          {formatMoney(
                            round2(
                              totalShared +
                                clubChargedTotal -
                                paid -
                                clubPaidTotal,
                            ),
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
              {hasDuplicateShares ? (
                <p className="mt-3 text-xs text-slate-400">
                  Some players have more than one share. Imported bookings can
                  record multiple shares per player — e.g. when someone covered
                  guests they invited and settled the split on their own.
                </p>
              ) : null}
            </div>
          </Card>
          </BookingSection>
        </div>

        {/* Edit booking */}
        <BookingSection tab="edit" className="space-y-5">
          <Card className="scroll-mt-28 p-4" id="edit-booking">
            <h2 className="mb-3 text-sm font-semibold text-slate-700">
              Edit booking
            </h2>
            <BookingForm action={updateBooking} booking={b} feedback />
          </Card>
          <Card>
            <h2 className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-700">
              Activity log
            </h2>
            <p className="border-b border-slate-100 px-4 py-2 text-xs text-slate-500">
              RSVP changes for this booking. Automatic is a waitlist fill (for
              example after a court cap increased or a Going seat opened) or
              default Going when the booking was created. Manual is a player or
              admin tapping RSVP.
            </p>
            <ActivityLog rows={activityRows} />
          </Card>
          <Card className="border-rose-200 p-4">
            <h2 className="mb-2 text-sm font-semibold text-rose-700">
              Danger zone
            </h2>
            <ConfirmButton
              action={deleteBooking}
              message="Delete this booking? If it already has shares the booking will be cancelled instead of permanently deleted. This cannot be undone from the UI."
              hidden={{ id: b.id }}
              pendingLabel="Deleting…"
            >
              Delete / cancel booking
            </ConfirmButton>
          </Card>
        </BookingSection>
      </div>

      <BookingActionBar
        code={b.booking_code ?? "Booking"}
        statusLabel={b.status.replaceAll("_", " ")}
        markPlayed={
          b.status === "booked" || b.status === "for_booking" ? (
            <ActionForm
              action={setBookingStatus}
              className="w-full md:w-auto"
              pendingLabel="Marking Played…"
              hidden={
                <>
                  <input type="hidden" name="id" value={b.id} />
                  <input type="hidden" name="status" value="played" />
                </>
              }
            >
              <SubmitButton pendingLabel="…">Mark Played</SubmitButton>
            </ActionForm>
          ) : null
        }
      />
      </BookingPhoneTabs>
    </div>
  );
}
