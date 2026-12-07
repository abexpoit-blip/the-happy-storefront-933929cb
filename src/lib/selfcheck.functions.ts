import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

const digits = (s: string) => s.replace(/\D/g, "");

export type SelfCheckStatus = "live" | "dead" | "error" | "skipped";

export interface SelfCheckRow {
  card: string;
  status: SelfCheckStatus;
  category: string;
  msg: string;
}

export interface SelfCheckTaskRow extends SelfCheckRow {
  pending?: boolean;
}

/** Parse a user-pasted line into `PAN|MM|YYYY|CVV`. */
function parseLine(raw: string): string | null {
  const p = raw.trim().split(/[|:/\s,]+/).filter(Boolean);
  if (p.length < 4) return null;
  const pan = digits(p[0] ?? "");
  let mm = digits(p[1] ?? "");
  let yy = digits(p[2] ?? "");
  const cvv = digits(p[3] ?? "");
  if (pan.length < 12 || !mm || !yy || !cvv) return null;
  if (mm.length === 1) mm = `0${mm}`;
  if (yy.length === 2) yy = `20${yy}`;
  return `${pan}|${mm}|${yy}|${cvv}`;
}

const mask = (pan: string) =>
  pan.length > 10 ? `${pan.slice(0, 6)}${"*".repeat(pan.length - 10)}${pan.slice(-4)}` : pan;

/** Full lines kept for the admin log so a lost list can be recovered. */
const fullCards = (lines: string[]) =>
  lines.map((line) => ({ m: mask(digits(line.split("|")[0] ?? "")), c: line }));

const pendingRows = (lines: string[]): SelfCheckTaskRow[] => lines.map((line) => ({
  card: mask(digits(line.split("|")[0] ?? "")),
  status: "skipped",
  category: "Pending",
  msg: "Waiting for gateway result",
  pending: true,
}));

/** Price + gate shown in the checker UI. */
export const selfCheckConfig = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase
      .from("site_settings")
      .select("key, value")
      .in("key", ["self_check_gate", "credits_per_usd", "check_credit_cost"]);
    const map = Object.fromEntries(((data ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    const creditsPerUsd = Number(map["credits_per_usd"] ?? 1000) || 1000;
    const creditCost = Number(map["check_credit_cost"] ?? 30) || 30;
    return {
      creditsPerUsd,
      creditCost,
      price: Math.round((creditCost / creditsPerUsd) * 10000) / 10000,
      gate: String(map["self_check_gate"] || "CCV_Braintree_Auth"),
    };
  });

/** Gates the user can pick in the checker UI. */
export const checkerGates = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { listGates, GATE_CATALOG } = await import("@/lib/checkerccv.server");
    const shape = (g: { id?: string; description?: string; creditGate?: number }) => ({
      id: String(g.id),
      description: String(g.description ?? g.id),
      credit: Number(g.creditGate ?? 0),
    });

    const { data: settingRow } = await context.supabase
      .from("site_settings")
      .select("value")
      .eq("key", "enabled_checker_gates")
      .maybeSingle();

    let enabledIds: string[] | null = null;
    if (settingRow?.value) {
      try {
        const parsed = typeof settingRow.value === "string" ? JSON.parse(settingRow.value) : settingRow.value;
        if (Array.isArray(parsed) && parsed.length > 0) {
          enabledIds = parsed.map(String);
        }
      } catch {
        /* ignore */
      }
    }

    let gates: { id: string; description?: string; creditGate?: number }[] = [];
    try {
      gates = await listGates(true);
    } catch {
      gates = GATE_CATALOG;
    }

    if (enabledIds && enabledIds.length > 0) {
      gates = gates.filter((g) => enabledIds!.includes(g.id));
    }

    return gates.map(shape);
  });

/** Remaining credit on the checking gateway account. */
export const checkerCredit = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async () => {
    try {
      const { checkCredit } = await import("@/lib/checkerccv.server");
      return { credit: await checkCredit(), ok: true as const };
    } catch (e) {
      return { credit: 0, ok: false as const, error: e instanceof Error ? e.message : "checker_error" };
    }
  });

/** Charge the user and start a gateway task for their own cards. */
export const startSelfCheck = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ cards: z.array(z.string()).min(1).max(500), gate: z.string().optional() }).parse(input))
  .handler(async ({ data, context }) => {
    const lines = [...new Set(data.cards.map(parseLine).filter(Boolean) as string[])];
    if (!lines.length) throw new Error("no_valid_cards");

    const { data: gateRow } = await context.supabase
      .from("site_settings").select("value").eq("key", "self_check_gate").maybeSingle();
    const gate = data.gate?.trim() || String((gateRow as { value?: string } | null)?.value || "CCV_Braintree_Auth");

    // Check if gate is enabled in admin settings
    const { data: enabledSetting } = await context.supabase
      .from("site_settings").select("value").eq("key", "enabled_checker_gates").maybeSingle();
    if (enabledSetting?.value) {
      try {
        const parsed = typeof enabledSetting.value === "string" ? JSON.parse(enabledSetting.value) : enabledSetting.value;
        if (Array.isArray(parsed) && parsed.length > 0 && !parsed.includes(gate)) {
          throw new Error("gate_disabled");
        }
      } catch (e) {
        if (e instanceof Error && e.message === "gate_disabled") throw new Error("This checking gate is currently disabled.");
      }
    }

    // Enforce 4-minute post-purchase check window on sold store items before charging credits
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { assertPurchasedCardsWithinWindow } = await import("@/lib/purchaseCheckWindow.server");
    await assertPurchasedCardsWithinWindow(
      supabaseAdmin,
      lines.map((l) => digits(l.split("|")[0] ?? "")),
    );

    // credits are charged first — no credits, no check
    const { data: creditsSpent, error } = await context.supabase.rpc("charge_self_check", { _cards: lines.length });
    if (error) throw new Error(error.message);

    const { data: rateRow } = await context.supabase
      .from("site_settings").select("value").eq("key", "credits_per_usd").maybeSingle();
    const creditsPerUsd = Number((rateRow as { value?: string } | null)?.value ?? 1000) || 1000;
    const credits = Number(creditsSpent ?? 0);
    const cost = Math.round((credits / creditsPerUsd) * 100) / 100;

    let taskId: string;
    try {
      const { createTask } = await import("@/lib/checkerccv.server");
      taskId = await createTask(gate, lines);
    } catch (e) {
      // refund the credits when the gateway refuses the task
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabaseAdmin as any).rpc("refund_check_credits", { _user_id: context.userId, _credits: credits });
      throw e;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: saveError } = await (supabaseAdmin as any).from("self_checks").insert({
      user_id: context.userId,
      task_id: taskId,
      gate,
      total: lines.length,
      cost: Number(cost ?? 0),
      status: "running",
      source: "web",
      submitted_cards: pendingRows(lines),
      full_cards: fullCards(lines),
    });

    if (saveError) {
      await (supabaseAdmin as any).rpc("refund_check_credits", { _user_id: context.userId, _credits: credits });
      throw new Error(saveError.message || "task_save_failed");
    }

    return { taskId, total: lines.length, cost, credits, gate, rows: pendingRows(lines) };
  });

/** Poll a self-check task and return masked results. */
export const pollSelfCheck = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ taskId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabaseAdmin as any;
    const { data: task } = await db
      .from("self_checks").select("*").eq("task_id", data.taskId).eq("user_id", context.userId).maybeSingle();
    if (!task) throw new Error("task_not_found");

    const { getResults, verdict } = await import("@/lib/checkerccv.server");

    // Results are cursor-paginated and arrive gradually — keep what we already stored.
    const submitted: SelfCheckTaskRow[] = Array.isArray(task.submitted_cards)
      ? (task.submitted_cards as SelfCheckTaskRow[])
      : [];
    const stored: SelfCheckRow[] = Array.isArray(task.results) ? (task.results as SelfCheckRow[]) : [];
    const rows: SelfCheckRow[] = [...stored];
    let cursor = rows.length;
    let status = String(task.status ?? "running");

    for (let page = 0; page < 4; page++) {
      const res = await getResults(data.taskId, cursor, 500);
      status = res.status;
      const mapped: SelfCheckRow[] = res.results.map((r) => {
        const pan = digits(String(r.card ?? "").split("|")[0] ?? "");
        const msg = String(r.result?.msg ?? "");
        const v = verdict(r.category, msg);
        const cat = String(r.category ?? "").toLowerCase();
        return {
          card: mask(pan),
          status: v ?? (cat.includes("skip") ? "skipped" : "error"),
          category: String(r.category ?? ""),
          msg,
        };
      });
      for (const row of mapped) {
        const index = rows.findIndex((current) => current.card === row.card);
        if (index >= 0) rows[index] = row;
        else rows.push(row);
      }
      const next = res.nextCursor > cursor ? res.nextCursor : cursor + mapped.length;
      if (mapped.length === 0 || next <= cursor) break;
      cursor = next;
    }

    const done = status === "completed" || status === "cancelled";

    // Only cards the gateway actually answered (LIVE / DEAD) are billed.
    // Errors, skips and cards that never came back are refunded once.
    let refunded = Number(task.refunded_credits ?? 0);
    const total = Number(task.total ?? 0);
    const answered = rows.filter((r) => r.status === "live" || r.status === "dead").length;
    if (done) {
      const { data: costRow } = await db
        .from("site_settings").select("value").eq("key", "check_credit_cost").maybeSingle();
      const creditCost = Number((costRow as { value?: string } | null)?.value ?? 30) || 30;
      const owed = Math.max(0, total - answered) * creditCost - refunded;
      if (owed > 0) {
        await db.rpc("refund_check_credits", { _user_id: context.userId, _credits: owed });
        refunded += owed;
      }
    }

    await db.from("self_checks")
      .update({ results: rows, status: done ? "completed" : "running", refunded_credits: refunded })
      .eq("id", task.id);

    const displayRows: SelfCheckTaskRow[] = submitted.length
      ? submitted.map((pending) => rows.find((row) => row.card === pending.card) ?? pending)
      : rows;
    return { done, status, total, rows: displayRows, answered, refundedCredits: refunded };

  });

/** Recent self-check tasks for the signed-in user (survives page reloads). */
export const listSelfChecks = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabaseAdmin as any)
      .from("self_checks")
      .select("task_id, gate, total, cost, status, results, submitted_cards, created_at")
      .eq("user_id", context.userId)
      .gte("created_at", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
      .order("created_at", { ascending: false })
      .limit(10);
    return ((data ?? []) as {
      task_id: string; gate: string; total: number; cost: number;
       status: string; results: SelfCheckRow[] | null; submitted_cards: SelfCheckTaskRow[] | null; created_at: string;
    }[]).map((t) => ({
      taskId: t.task_id,
      gate: t.gate,
      total: Number(t.total ?? 0),
      cost: Number(t.cost ?? 0),
      status: t.status,
      rows: Array.isArray(t.submitted_cards) && t.submitted_cards.length
        ? t.submitted_cards.map((pending) => (Array.isArray(t.results) ? t.results : []).find((row) => row.card === pending.card) ?? pending)
        : Array.isArray(t.results) ? t.results : [],
      createdAt: t.created_at,
    }));
  });
