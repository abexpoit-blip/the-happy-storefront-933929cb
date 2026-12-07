import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { json } from "@/lib/apiAuth.server";
import { digits, maskPan, parseCardLine } from "@/lib/cardLine";
import { CLIENT_FEE_PERCENT, withFee } from "@/lib/fees";
import {
  adminDb,
  botAccountSnapshot,
  botSecretOk,
  botSecretTag,
  getOrCreateBotAccount,
  siteOrigin,
} from "@/lib/botApi.server";

const baseSchema = z.object({
  telegram_id: z.coerce.number().int().positive(),
  username: z.preprocess((v) => (typeof v === "string" ? v.trim().slice(0, 100) : null), z.string().nullish()),
  first_name: z.preprocess((v) => (typeof v === "string" ? v.trim().slice(0, 100) : null), z.string().nullish()),
  ref: z.preprocess((v) => (typeof v === "string" ? v.trim().slice(0, 64) : null), z.string().nullish()),
});

const pending = (line: string) => ({
  card: maskPan(digits(line.split("|")[0] ?? "")),
  status: "skipped" as const,
  category: "Pending",
  msg: "Waiting for gateway result",
  pending: true,
});

export const Route = createFileRoute("/api/public/bot/$action")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        if (!botSecretOk(request)) return json({ status: "error", message: "unauthorized" }, 401);

        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ status: "error", message: "invalid_body" }, 400);
        }

        let base: z.infer<typeof baseSchema>;
        try {
          base = baseSchema.parse(body);
        } catch {
          return json({ status: "error", message: "invalid_body" }, 400);
        }

        const action = params.action;
        const db = await adminDb();

        if (action === "health") {
          const checks = await Promise.all([
            db.from("telegram_accounts").select("telegram_id").limit(1),
            db.from("profiles").select("id, balance, bonus_balance, referral_code").limit(1),
            db.from("self_checks").select("id, source, submitted_cards, full_cards, refunded_usd").limit(1),
            db.from("api_keys").select("id, user_id, prefix, active").limit(1),
            db.rpc("bot_check_price"),
          ]);
          const failed = checks.find((result) => result.error);
          if (failed?.error) {
            return json({ status: "error", message: `bot_setup_incomplete: ${failed.error.message}` }, 503);
          }
          return json({ status: "success", service: "zoru-bot-bridge", auth_tag: botSecretTag() });
        }

        let account;
        try {
          account = await getOrCreateBotAccount({
            telegramId: base.telegram_id,
            username: base.username ?? null,
            firstName: base.first_name ?? null,
            ref: base.ref ?? null,
          });
        } catch (e) {
          return json(
            { status: "error", message: e instanceof Error ? e.message : "account_error" },
            500,
          );
        }

        let snapshot;
        try {
          snapshot = await botAccountSnapshot(account);
        } catch (e) {
          return json(
            { status: "error", message: e instanceof Error ? e.message : "account_snapshot_failed" },
            503,
          );
        }
        if (snapshot.blocked && action !== "session") {
          return json({ status: "error", message: "account_banned" }, 403);
        }

        try {
          switch (action) {
            /* ---------------- account ---------------- */
            case "session": {
              // Auto-check any recent pending crypto deposits for this user
              try {
                const { data: pendingDeps } = await db
                  .from("deposits")
                  .select("id, invoice_id, wallet_address, amount, status")
                  .eq("user_id", account.userId)
                  .eq("status", "pending")
                  .order("created_at", { ascending: false })
                  .limit(3);

                if (pendingDeps && pendingDeps.length > 0) {
                  for (const dep of pendingDeps) {
                    let isApproved = false;
                    let txId: string | null = null;
                    if (dep.invoice_id) {
                      try {
                        const { getOperation } = await import("@/lib/plisio.server");
                        const op = await getOperation(dep.invoice_id);
                        if (op && (op.status === "completed" || op.status === "paid" || op.status === "confirmed")) {
                          isApproved = true;
                          txId = op.tx_url ?? null;
                        }
                      } catch {}
                    }
                    if (!isApproved && dep.wallet_address) {
                      try {
                        const { checkLtcBlockchain } = await import("@/lib/plisio.server");
                        const bc = await checkLtcBlockchain(dep.wallet_address);
                        if (bc.confirmed && bc.receivedLtc > 0) {
                          isApproved = true;
                          txId = bc.txid ?? null;
                        }
                      } catch {}
                    }
                    if (isApproved) {
                      const { data: res } = await db.rpc("settle_crypto_deposit", {
                        _invoice_id: dep.invoice_id || dep.id,
                        _status: "approved",
                        _confirmations: 1,
                        _txid: txId,
                      });
                      if (res === "approved") {
                        try {
                          await db.rpc("award_referral_bonus", { _user_id: account.userId });
                        } catch {}
                      }
                    }
                  }
                }
                  // Refresh balance
                  const { data: prof } = await db.from("profiles").select("balance").eq("id", account.userId).maybeSingle();
                  if (prof && typeof prof.balance === "number") {
                    snapshot.balance = prof.balance;
                  }
              } catch {
                /* non-blocking inline reconciliation */
              }
              return json({ status: "success", account: snapshot });
            }

            /* ---------------- gates ---------------- */
            case "gates": {
              const { listGates, GATE_CATALOG } = await import("@/lib/checkerccv.server");
              let gates: { id: string; description?: string }[];
              try {
                gates = await listGates(true);
              } catch {
                gates = [];
              }
              let list = (gates.length ? gates : GATE_CATALOG).map((g) => ({
                id: String(g.id),
                description: String(g.description ?? g.id),
              }));

              const { data: enabledRow } = await db
                .from("site_settings")
                .select("value")
                .eq("key", "enabled_checker_gates")
                .maybeSingle();
              if (enabledRow?.value) {
                try {
                  const parsed = typeof enabledRow.value === "string" ? JSON.parse(enabledRow.value) : enabledRow.value;
                  if (Array.isArray(parsed) && parsed.length > 0) {
                    list = list.filter((g) => parsed.includes(g.id));
                  }
                } catch { /* ignore */ }
              }

              return json({ status: "success", gates: list, selected: snapshot.gate ?? snapshot.default_gate });
            }

            case "setgate": {
              const gate = String(body["gate"] ?? "").trim().slice(0, 80);
              if (!gate) return json({ status: "error", message: "gate_required" }, 400);
              const { listGates, GATE_CATALOG } = await import("@/lib/checkerccv.server");
              let allowed = GATE_CATALOG.map((item) => item.id);
              try {
                const remote = await listGates(true);
                if (remote.length) allowed = Array.from(new Set([...allowed, ...remote.map((item) => String(item.id))]));
              } catch {
                // Fall back to the local catalog when the provider is unavailable.
              }

              const { data: enabledRow } = await db
                .from("site_settings")
                .select("value")
                .eq("key", "enabled_checker_gates")
                .maybeSingle();
              if (enabledRow?.value) {
                try {
                  const parsed = typeof enabledRow.value === "string" ? JSON.parse(enabledRow.value) : enabledRow.value;
                  if (Array.isArray(parsed) && parsed.length > 0) {
                    allowed = allowed.filter((id) => parsed.includes(id));
                  }
                } catch { /* ignore */ }
              }

              if (!allowed.includes(gate)) return json({ status: "error", message: "invalid_gate" }, 400);
              const { error } = await db
                .from("telegram_accounts")
                .update({ gate })
                .eq("telegram_id", account.telegramId);
              if (error) return json({ status: "error", message: "gate_save_failed" }, 500);
              return json({ status: "success", gate });
            }

            /* ---------------- deposit ---------------- */
            case "deposit": {
              const amount = Number(body["amount"] ?? 0);
              if (!Number.isFinite(amount) || amount < 1 || amount > 100000) {
                return json({ status: "error", message: "invalid_amount" }, 400);
              }
              const { createLtcInvoice } = await import("@/lib/plisio.server");
              const { credit, fee, charged } = withFee(amount);
              const origin = siteOrigin(request);

              const { error: expireError } = await db.rpc("expire_stale_deposits");
              if (expireError) return json({ status: "error", message: "deposit_cleanup_failed" }, 500);

              // Supersede any previous uncompleted pending deposit for this user so they are never blocked
              await db
                .from("deposits")
                .update({ status: "expired", admin_note: "Superseded by newer deposit request" })
                .eq("user_id", account.userId)
                .eq("status", "pending");

              const { data: dep, error } = await db
                .from("deposits")
                .insert({
                  user_id: account.userId,
                  amount: credit,
                  method: "crypto",
                  status: "pending",
                  crypto_currency: "LTC",
                  fee_percent: CLIENT_FEE_PERCENT,
                  fee_amount: fee,
                  charged_amount: charged,
                })
                .select("id")
                .single();
              if (error || !dep) return json({ status: "error", message: "deposit_create_failed" }, 500);

              let inv;
              try {
                const { data: payer } = await db
                  .from("profiles")
                  .select("email")
                  .eq("id", account.userId)
                  .maybeSingle();
                const payerEmail = payer?.email || `tg${account.telegramId}@bot.zoru.cc`;
                inv = await createLtcInvoice({
                  usdAmount: charged,
                  orderNumber: dep.id,
                  callbackUrl: `${origin}/api/public/deposit-callback`,
                  successUrl: `${origin}/recharge?payment=success&deposit=${dep.id}`,
                  failUrl: `${origin}/recharge?payment=failed&deposit=${dep.id}`,
                  email: String(payerEmail),
                });
              } catch (e) {
                const detail = e instanceof Error ? e.message : String(e);
                await db
                  .from("deposits")
                  .update({ status: "rejected", admin_note: `Gateway error: ${detail}`.slice(0, 400) })
                  .eq("id", dep.id);
                return json({ status: "error", message: detail }, 502);
              }

              const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
              const { error: invoiceSaveError } = await db
                .from("deposits")
                .update({
                  invoice_id: inv.txn_id,
                  wallet_address: inv.wallet_hash,
                  crypto_amount: String(inv.amount),
                  reference: inv.txn_id,
                  invoice_url: inv.invoice_url ?? null,
                  expires_at: expiresAt,
                })
                .eq("id", dep.id);
              if (invoiceSaveError) {
                return json({ status: "error", message: "deposit_invoice_save_failed" }, 500);
              }

              return json({
                status: "success",
                deposit_id: dep.id,
                credit,
                fee,
                charged,
                currency: "LTC",
                wallet_address: inv.wallet_hash,
                crypto_amount: String(inv.amount),
                invoice_url: inv.invoice_url ?? null,
                expires_ms: Date.parse(expiresAt),
              });
            }

            case "deposits": {
              const { data, error } = await db
                .from("deposits")
                .select("id, amount, status, crypto_amount, invoice_url, created_at")
                .eq("user_id", account.userId)
                .order("created_at", { ascending: false })
                .limit(10);
              if (error) return json({ status: "error", message: "deposit_history_failed" }, 500);
              return json({ status: "success", deposits: data ?? [] });
            }

            /* ---------------- checking ---------------- */
            case "check": {
              const raw = Array.isArray(body["cards"]) ? (body["cards"] as unknown[]) : [];
              const lines = [
                ...new Set(raw.map((c) => parseCardLine(String(c))).filter(Boolean) as string[]),
              ].slice(0, 500);
              if (!lines.length) return json({ status: "error", message: "no_valid_cards" }, 400);

              try {
                const { assertPurchasedCardsWithinWindow } = await import("@/lib/purchaseCheckWindow.server");
                await assertPurchasedCardsWithinWindow(
                  db,
                  lines.map((l) => digits(l.split("|")[0] ?? "")),
                );
              } catch (e) {
                const msg = e instanceof Error ? e.message : "check_blocked";
                return json({ status: "error", message: msg }, msg === "purchased_check_expired" ? 403 : 500);
              }

              const gate =
                String(body["gate"] ?? "").trim() || snapshot.gate || snapshot.default_gate;

              const { data: cost, error: chargeError } = await db.rpc("bot_charge_check", {
                _user_id: account.userId,
                _cards: lines.length,
              });
              if (chargeError) {
                return json({ status: "error", message: chargeError.message }, 402);
              }

              let taskId: string;
              try {
                const { createTask } = await import("@/lib/checkerccv.server");
                taskId = await createTask(gate, lines);
              } catch (e) {
                await db.rpc("bot_refund_check", { _user_id: account.userId, _amount: Number(cost ?? 0) });
                return json(
                  { status: "error", message: e instanceof Error ? e.message : "gateway_error" },
                  502,
                );
              }

              const { error: saveError } = await db.from("self_checks").insert({
                user_id: account.userId,
                task_id: taskId,
                gate,
                total: lines.length,
                cost: Number(cost ?? 0),
                status: "running",
                source: "bot",
                submitted_cards: lines.map(pending),
                full_cards: lines.map((line) => ({
                  m: maskPan(digits(line.split("|")[0] ?? "")),
                  c: line,
                })),
              });
              if (saveError) {
                await db.rpc("bot_refund_check", {
                  _user_id: account.userId,
                  _amount: Number(cost ?? 0),
                });
                return json({ status: "error", message: "task_save_failed" }, 500);
              }

              return json({
                status: "success",
                task_id: taskId,
                total: lines.length,
                gate,
                cost: Number(cost ?? 0),
              });
            }

            case "result": {
              const taskId = String(body["task_id"] ?? "").trim();
              if (!taskId) return json({ status: "error", message: "task_id_required" }, 400);

              const { data: task, error: taskError } = await db
                .from("self_checks")
                .select("*")
                .eq("task_id", taskId)
                .eq("user_id", account.userId)
                .maybeSingle();
              if (taskError) return json({ status: "error", message: "task_lookup_failed" }, 500);
              if (!task) return json({ status: "error", message: "task_not_found" }, 404);

              const stored = Array.isArray(task.results) ? task.results : [];
              const rows = [...stored] as {
                card: string;
                status: string;
                category: string;
                msg: string;
              }[];
              let cursor = rows.length;
              let state = String(task.status ?? "running");

              if (state !== "completed" && state !== "cancelled") {
                const { getResults, verdict } = await import("@/lib/checkerccv.server");
                for (let page = 0; page < 4; page++) {
                  const res = await getResults(taskId, cursor, 500);
                  state = res.status;
                  const mapped = res.results.map((r) => {
                    const pan = digits(String(r.card ?? "").split("|")[0] ?? "");
                    const msg = String(r.result?.msg ?? "");
                    const v = verdict(r.category, msg);
                    const cat = String(r.category ?? "").toLowerCase();
                    return {
                      card: maskPan(pan),
                      status: v ?? (cat.includes("skip") ? "skipped" : "error"),
                      category: String(r.category ?? ""),
                      msg,
                    };
                  });
                  for (const row of mapped) {
                    const i = rows.findIndex((c) => c.card === row.card);
                    if (i >= 0) rows[i] = row;
                    else rows.push(row);
                  }
                  const next = res.nextCursor > cursor ? res.nextCursor : cursor + mapped.length;
                  if (mapped.length === 0 || next <= cursor) break;
                  cursor = next;
                }
              }

              const done = state === "completed" || state === "cancelled";
              const total = Number(task.total ?? 0);
              const answered = rows.filter((r) => r.status === "live" || r.status === "dead").length;
              let refunded = Number(task.refunded_usd ?? 0);

              if (done && total > 0) {
                const { data: settled, error: settleError } = await db.rpc("settle_bot_check_refund", {
                  _check_id: task.id,
                  _user_id: account.userId,
                  _answered: answered,
                });
                if (settleError) return json({ status: "error", message: "refund_settlement_failed" }, 500);
                refunded = Number(settled ?? refunded);
              }

              const { error: resultSaveError } = await db
                .from("self_checks")
                .update({
                  results: rows,
                  status: done ? "completed" : "running",
                })
                .eq("id", task.id);
              if (resultSaveError) return json({ status: "error", message: "result_save_failed" }, 500);

              return json({
                status: "success",
                done,
                total,
                answered,
                refunded,
                live: rows.filter((r) => r.status === "live").length,
                dead: rows.filter((r) => r.status === "dead").length,
                rows,
              });
            }

            case "tasks": {
              const { data, error } = await db
                .from("self_checks")
                .select("task_id, gate, total, cost, status, created_at")
                .eq("user_id", account.userId)
                .order("created_at", { ascending: false })
                .limit(10);
              if (error) return json({ status: "error", message: "task_history_failed" }, 500);
              return json({ status: "success", tasks: data ?? [] });
            }

            /* ---------------- API access ---------------- */
            case "apikey": {
              const { data: key, error } = await db.rpc("bot_purchase_api_key", {
                _user_id: account.userId,
              });
              if (error) return json({ status: "error", message: error.message }, 402);
              return json({ status: "success", key, fee: snapshot.api_fee });
            }

            /* ---------------- deposit_status ---------------- */
            case "deposit_status": {
              const invoiceId = String(body["invoice_id"] ?? "").trim();
              const depositId = String(body["deposit_id"] ?? "").trim();
              if (!invoiceId && !depositId) return json({ status: "error", message: "invoice_id_or_deposit_id_required" }, 400);

              let query = db
                .from("deposits")
                .select("id, amount, status, crypto_amount, invoice_url, created_at, expires_at, charged_amount, invoice_id, wallet_address")
                .eq("user_id", account.userId);
              if (depositId) query = query.eq("id", depositId);
              else query = query.eq("invoice_id", invoiceId);
              const { data: dep, error: depErr } = await query.maybeSingle();
              if (depErr) return json({ status: "error", message: "deposit_lookup_failed" }, 500);
              if (!dep) return json({ status: "error", message: "deposit_not_found" }, 404);

              // If still pending, actively check Plisio API & direct blockchain verification
              if (dep.status === "pending") {
                let approved = false;
                let txUrl = "";
                let confs = 1;

                // 1. Try Plisio API
                if (dep.invoice_id) {
                  try {
                    const { getOperation, mapStatus } = await import("@/lib/plisio.server");
                    const op = await getOperation(dep.invoice_id);
                    if (op && op.status) {
                      const mapped = mapStatus(op.status, op.amount, dep.crypto_amount, Number(op.confirmations ?? 0));
                      if (mapped === "approved") {
                        approved = true;
                        txUrl = op.tx_url || "";
                        confs = Number(op.confirmations ?? 1) || 1;
                      }
                    }
                  } catch {
                    /* try blockchain check next */
                  }
                }

                // 2. Direct Blockchain Verification (bypasses gateway lag or mismatch)
                if (!approved && dep.wallet_address) {
                  try {
                    const { checkLtcBlockchain } = await import("@/lib/plisio.server");
                    const bc = await checkLtcBlockchain(dep.wallet_address);
                    if (bc.confirmed) {
                      approved = true;
                      confs = bc.confirmations || 1;
                    }
                  } catch {
                    /* fallback to pending */
                  }
                }

                // Settle if verified by either gateway or blockchain
                if (approved) {
                  const { data: settleRes } = await db.rpc("settle_crypto_deposit", {
                    _invoice_id: dep.invoice_id || dep.id,
                    _status: "approved",
                    _confirmations: confs,
                    _txid: txUrl || undefined,
                  });

                  if (settleRes === "approved" || settleRes === "already_approved") {
                    try {
                      await db.rpc("award_referral_bonus", { _user_id: account.userId });
                    } catch {
                      // ignore
                    }
                    dep.status = "approved";

                    // Notify user in Telegram
                    const TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
                    if (TOKEN && base.telegram_id) {
                      const { data: prof } = await db
                        .from("profiles")
                        .select("balance")
                        .eq("id", account.userId)
                        .maybeSingle();
                      const bal = Number(prof?.balance ?? 0).toFixed(2);
                      await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          chat_id: base.telegram_id,
                          text: [
                            `━━━━━━━━━━━━━━━━━━━`,
                            `🎉 <b>DEPOSIT CONFIRMED!</b>`,
                            `━━━━━━━━━━━━━━━━━━━`,
                            `Your cryptocurrency recharge has been verified!`,
                            ``,
                            `💵 <b>Credited:</b> <code>$${Number(dep.amount).toFixed(2)}</code>`,
                            `💰 <b>Current Balance:</b> <code>$${bal}</code>`,
                            ``,
                            `⚡ <i>Your funds are ready for use immediately!</i>`,
                            `━━━━━━━━━━━━━━━━━━━`,
                          ].join("\n"),
                          parse_mode: "HTML",
                        }),
                      }).catch(() => {});
                    }
                  }
                }
              }

              // If not approved and expired (either past expires_at or older than 30 minutes), auto-reject in DB
              const isExpired =
                (dep.expires_at && new Date(dep.expires_at).getTime() < Date.now()) ||
                (dep.created_at && new Date(dep.created_at).getTime() + 30 * 60 * 1000 < Date.now());
              if (dep.status === "pending" && isExpired) {
                await db
                  .from("deposits")
                  .update({
                    status: "rejected",
                    admin_note: "Expired: unpaid after 30 minutes",
                  })
                  .eq("id", dep.id);
                dep.status = "rejected";
              }

              return json({
                status: "success",
                deposit_status: dep.status,
                amount: dep.amount,
                charged_amount: dep.charged_amount,
                crypto_amount: dep.crypto_amount,
                invoice_url: dep.invoice_url,
                created_at: dep.created_at,
                expires_at: dep.expires_at,
              });
            }

            /* ---------------- bot_settings (public read for bot) -------- */
            case "bot_settings": {
              const { data: rows, error: settErr } = await db
                .from("site_settings")
                .select("key, value")
                .in("key", [
                  "bot_maintenance",
                  "bot_maintenance_msg",
                  "bot_notice",
                  "checker_enabled",
                  "bot_admin_contact",
                  "bot_website_url",
                ]);
              if (settErr) return json({ status: "error", message: "settings_fetch_failed" }, 500);
              const map: Record<string, string> = {};
              for (const r of rows ?? []) map[(r as { key: string; value: string }).key] = (r as { key: string; value: string }).value;
              return json({
                status: "success",
                bot_maintenance: map["bot_maintenance"] === "true",
                bot_maintenance_msg: map["bot_maintenance_msg"] ?? "🔧 Under maintenance.",
                bot_notice: map["bot_notice"] ?? "",
                checker_enabled: map["checker_enabled"] !== "false",
                bot_admin_contact: map["bot_admin_contact"] ?? "https://t.me/Zorushop_service",
                bot_website_url: map["bot_website_url"] ?? "https://zoru.cc/",
              });
            }

            /* ---------------- broadcast (admin-only via extra header) --- */
            case "broadcast": {
              // Extra admin guard: requires x-broadcast-key header matching BOT_ADMIN_SECRET
              const broadcastKey = request.headers.get("x-broadcast-key") ?? "";
              const adminSecret = (process.env.BOT_ADMIN_SECRET ?? "").trim();
              if (!broadcastKey || broadcastKey !== adminSecret) {
                return json({ status: "error", message: "broadcast_unauthorized" }, 403);
              }
              const broadcastText = String(body["text"] ?? "").trim();
              if (!broadcastText) return json({ status: "error", message: "text_required" }, 400);

              // Get all non-banned telegram accounts with their telegram_id
              const { data: tgAccounts, error: acctErr } = await db
                .from("telegram_accounts")
                .select("telegram_id")
                .eq("banned", false)
                .limit(5000);
              if (acctErr) return json({ status: "error", message: "accounts_fetch_failed" }, 500);

              const TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
              if (!TOKEN) return json({ status: "error", message: "bot_token_not_configured" }, 503);

              let sent = 0;
              let failed = 0;
              const TGAPI = `https://api.telegram.org/bot${TOKEN}`;
              for (const acct of tgAccounts ?? []) {
                try {
                  const r = await fetch(`${TGAPI}/sendMessage`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      chat_id: (acct as { telegram_id: number | string }).telegram_id,
                      text: broadcastText,
                      parse_mode: "HTML",
                      disable_web_page_preview: true,
                    }),
                    signal: AbortSignal.timeout(8000),
                  });
                  if (r.ok) sent++;
                  else failed++;
                } catch {
                  failed++;
                }
                // Throttle: Telegram allows 30 msg/s to different chats
                await new Promise((r) => setTimeout(r, 40));
              }

              // Log the broadcast
              try {
                await db.from("bot_broadcasts").insert({
                  text: broadcastText,
                  sent_count: sent,
                  failed_count: failed,
                  target: "all",
                });
              } catch {}

              return json({ status: "success", sent, failed });
            }

            /* ---------------- latest_bases ---------------- */
            case "latest_bases": {
              const { data: rows, error: bErr } = await db
                .from("products")
                .select("base, brand, country, price, stock, created_at")
                .eq("active", true)
                .gt("stock", 0)
                .not("base", "is", null)
                .order("created_at", { ascending: false })
                .limit(250);

              if (bErr) return json({ status: "error", message: bErr.message }, 500);

              const baseMap = new Map<string, { base: string; count: number; brand: string; country: string; price: number; date: string }>();
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              for (const r of (rows ?? []) as any[]) {
                const b = (r.base || "").replace(/^\s*(admin|seller)[\s_\-.:]+/i, "");
                if (!b) continue;
                if (!baseMap.has(b)) {
                  baseMap.set(b, {
                    base: b,
                    count: r.stock || 1,
                    brand: r.brand || "VISA/MC",
                    country: r.country || "MIX",
                    price: Number(r.price || 1.5),
                    date: r.created_at,
                  });
                } else {
                  const existing = baseMap.get(b)!;
                  existing.count += (r.stock || 1);
                }
              }

              const list = Array.from(baseMap.values()).slice(0, 10);
              return json({ status: "success", bases: list });
            }

            default:
              return json({ status: "error", message: "unknown_action" }, 404);
          }
        } catch (e) {
          return json(
            { status: "error", message: e instanceof Error ? e.message : "server_error" },
            500,
          );
        }
      },
    },
  },
});
