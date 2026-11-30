import { describe, expect, it } from "vitest";
import {
  bookingConfirmationStoragePath,
  listedBookingConfirmations,
  removeListedConfirmation,
} from "./booking-confirmation-list";

describe("listedBookingConfirmations", () => {
  it("uses the list when any screenshot is stored there", () => {
    expect(listedBookingConfirmations(["a", "b"], "legacy")).toEqual(["a", "b"]);
  });

  it("falls back to the old single screenshot when the list is empty", () => {
    expect(listedBookingConfirmations([], "legacy")).toEqual(["legacy"]);
    expect(listedBookingConfirmations(null, "legacy")).toEqual(["legacy"]);
  });
});

describe("removeListedConfirmation", () => {
  it("removes only the chosen screenshot", () => {
    const result = removeListedConfirmation(["a", "b", "c"], "a", 1, "b");
    expect(result).toEqual({ ok: true, nextUrls: ["a", "c"], removedUrl: "b" });
  });

  it("clears a booking that only has the old single screenshot", () => {
    const result = removeListedConfirmation([], "only", 0, "only");
    expect(result).toEqual({ ok: true, nextUrls: [], removedUrl: "only" });
  });

  it("refuses a stale screenshot", () => {
    const result = removeListedConfirmation(["a", "b"], null, 0, "b");
    expect(result.ok).toBe(false);
  });

  it("refuses an index that is no longer on the booking", () => {
    const result = removeListedConfirmation(["a"], null, 2, "a");
    expect(result.ok).toBe(false);
  });
});

describe("bookingConfirmationStoragePath", () => {
  it("reads the object path from a public confirmation URL", () => {
    expect(
      bookingConfirmationStoragePath(
        "https://example.supabase.co/storage/v1/object/public/booking-confirmations/confirmations/PB-1-2.jpg?t=1",
      ),
    ).toBe("confirmations/PB-1-2.jpg");
  });

  it("ignores files that are not in this bucket", () => {
    expect(
      bookingConfirmationStoragePath(
        "https://example.supabase.co/storage/v1/object/public/payment-proofs/confirmations/x.jpg",
      ),
    ).toBeNull();
    expect(
      bookingConfirmationStoragePath(
        "https://example.supabase.co/storage/v1/object/public/booking-confirmations/confirmations/../secrets.jpg",
      ),
    ).toBeNull();
  });
});
