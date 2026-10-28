/**
 * M-Pesa B2C result / queue-timeout callbacks for seller payouts. Unsigned like
 * STK callbacks: the URL must carry the secret callback token, and a result only
 * counts when it matches the OriginatorConversationID / ConversationID of a
 * payout we're waiting on.
 */
import { safeEqual } from "@/lib/crypto";
import { audit } from "../audit";
import { b2cConfig, parseB2CResult } from "../payments/providers/daraja/b2c";
import { applyPayoutResult } from "./payouts";

const ACK = { ResultCode: 0, ResultDesc: "Accepted" };

export async function receivePayoutCallback(rawBody: string, ctx: { token: string; ip: string | null; source: "result" | "timeout" }) {
  let cfg;
  try {
    cfg = b2cConfig();
  } catch {
    cfg = null;
  }
  if (!cfg) return { status: 503, body: { ResultCode: 1, ResultDesc: "Not configured" } };
  if (!safeEqual(ctx.token, cfg.callbackToken)) return { status: 404, body: { ResultCode: 1, ResultDesc: "Rejected" } };
  if (cfg.callbackAllowedIps.length && (!ctx.ip || !cfg.callbackAllowedIps.includes(ctx.ip))) return { status: 403, body: { ResultCode: 1, ResultDesc: "Rejected" } };

  const parsed = parseB2CResult(rawBody);
  if (!parsed.ok) {
    await audit(null, { action: "resale.payout_callback_rejected", entityType: "resale_payout", metadata: { source: ctx.source, reason: parsed.reason } });
    return { status: 400, body: { ResultCode: 1, ResultDesc: "Rejected" } };
  }
  const outcome = await applyPayoutResult(parsed.result, ctx.source);
  if (outcome === "unknown") {
    await audit(null, {
      action: "resale.payout_callback_unmatched",
      entityType: "resale_payout",
      metadata: { source: ctx.source, originatorId: parsed.result.originatorConversationId, conversationId: parsed.result.conversationId, resultCode: parsed.result.resultCode },
    });
  }
  // Always acknowledge a well-formed result so M-Pesa stops resending it.
  return { status: 200, body: ACK };
}
