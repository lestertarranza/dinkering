import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { bookingConfirmationStoragePath } from "@/lib/booking-confirmation-list";

/**
 * Upload a court booking confirmation screenshot to Supabase Storage.
 * Returns the public URL, or null if no file / upload failed.
 * Uses the service-role client so it bypasses RLS.
 */
export async function uploadBookingConfirmation(
  file: File | null | undefined,
  bookingCode: string,
): Promise<string | null> {
  if (!file || file.size === 0) return null;

  const ext = file.name.split(".").pop()?.toLowerCase() ?? "jpg";
  const safeName = `${bookingCode}-${Date.now()}.${ext}`;
  const path = `confirmations/${safeName}`;

  const db = createAdminClient();
  const { data, error } = await db.storage
    .from("booking-confirmations")
    .upload(path, file, {
      contentType: file.type || "image/jpeg",
      upsert: false,
    });

  if (error || !data?.path) {
    console.error("[booking-confirmation] upload failed:", error?.message);
    return null;
  }

  const { data: urlData } = db.storage
    .from("booking-confirmations")
    .getPublicUrl(data.path);

  return urlData.publicUrl ?? null;
}

/**
 * Upload multiple booking confirmation screenshots. Returns the list of public
 * URLs for files that uploaded successfully (empty array if none provided).
 */
export async function uploadBookingConfirmations(
  files: File[],
  bookingCode: string,
): Promise<string[]> {
  const valid = files.filter((f) => f && f.size > 0);
  if (valid.length === 0) return [];
  const urls = await Promise.all(
    valid.map((f) => uploadBookingConfirmation(f, bookingCode)),
  );
  return urls.filter((u): u is string => Boolean(u));
}

/** Delete one confirmation file from storage. Missing or foreign URLs are ignored. */
export async function deleteBookingConfirmationFile(url: string): Promise<void> {
  const path = bookingConfirmationStoragePath(url);
  if (!path) return;
  try {
    const db = createAdminClient();
    const { error } = await db.storage.from("booking-confirmations").remove([path]);
    if (error) {
      console.error("[booking-confirmation] delete failed:", error.message);
    }
  } catch (err) {
    console.error("[booking-confirmation] delete failed:", err);
  }
}
