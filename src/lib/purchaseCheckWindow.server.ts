/** Server-only guard enforcing the 4-minute post-purchase check window on sold store items. */

export const PURCHASE_CHECK_WINDOW_MS = 4 * 60 * 1000;

/**
 * Throws `"purchased_check_expired"` if any submitted PAN belongs to a sold
 * store card (`product_keys.is_sold = true`) whose `sold_at` is older than 4 minutes.
 */
export async function assertPurchasedCardsWithinWindow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  pans: string[],
): Promise<void> {
  const uniquePans = [...new Set(pans.map((p) => p.replace(/\D/g, "")).filter(Boolean))];
  if (!uniquePans.length) return;

  const now = Date.now();
  for (let i = 0; i < uniquePans.length; i += 200) {
    const batch = uniquePans.slice(i, i + 200);
    const { data: soldKeys, error } = await db
      .from("product_keys")
      .select("pan, sold_at")
      .eq("is_sold", true)
      .in("pan", batch);
    if (error) throw new Error(error.message);

    for (const row of (soldKeys ?? []) as { pan?: string | null; sold_at?: string | null }[]) {
      const soldAt = row.sold_at ? new Date(String(row.sold_at)).getTime() : NaN;
      if (!Number.isFinite(soldAt) || now - soldAt > PURCHASE_CHECK_WINDOW_MS) {
        throw new Error("purchased_check_expired");
      }
    }
  }
}
