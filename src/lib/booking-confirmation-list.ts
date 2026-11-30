/** Screenshots shown for a booking. The list wins; the old single column is only a fallback. */
export function listedBookingConfirmations(
  urls: string[] | null | undefined,
  legacyUrl: string | null | undefined,
): string[] {
  if (urls && urls.length > 0) return urls;
  if (legacyUrl) return [legacyUrl];
  return [];
}

/**
 * Drop one screenshot by its position in the list the page rendered.
 * The expected URL must still match, so a stale page cannot remove a different image.
 */
export function removeListedConfirmation(
  urls: string[] | null | undefined,
  legacyUrl: string | null | undefined,
  index: number,
  expectedUrl: string,
):
  | { ok: true; nextUrls: string[]; removedUrl: string }
  | { ok: false; error: string } {
  const list = listedBookingConfirmations(urls, legacyUrl);
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return { ok: false, error: "That screenshot is no longer on this booking." };
  }
  if (list[index] !== expectedUrl) {
    return { ok: false, error: "That screenshot changed. Refresh and try again." };
  }
  return {
    ok: true,
    nextUrls: list.filter((_, i) => i !== index),
    removedUrl: list[index],
  };
}

/** Storage object path for a public booking-confirmation URL, or null if it is not one of ours. */
export function bookingConfirmationStoragePath(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const marker = "/object/public/booking-confirmations/";
  const at = pathname.indexOf(marker);
  if (at === -1) return null;
  let path: string;
  try {
    path = decodeURIComponent(pathname.slice(at + marker.length));
  } catch {
    return null;
  }
  if (!path.startsWith("confirmations/") || path.includes("..")) return null;
  return path;
}
