/**
 * M-Pesa B2C (Business to Customer): sends resale sellers their money.
 *
 *   POST {base}/mpesa/b2c/v3/paymentrequest
 *
 * Needs B2C enabled on a shortcode by Safaricom, plus an API initiator created in
 * the M-Pesa org portal. SecurityCredential is the initiator password encrypted
 * with Safaricom's certificate (the Daraja portal generates it). Results arrive
 * asynchronously at the ResultURL; QueueTimeOutURL is called if the request
 * expired in M-Pesa's queue. Like STK callbacks they're unsigned, so the URLs
 * carry the secret callback token and results are matched to the
 * OriginatorConversationID we generated.
 *
 * Off (null config) until DARAJA_B2C_SHORTCODE is set; payouts then wait for an
 * admin to send them by hand.
 */
import { authedPost, BUSY_CODES, DarajaRejectedError, DarajaUncertainError, errorFields } from "./client";
import { darajaConfig, DarajaConfigError, type DarajaConfig } from "./config";

export type B2CCommand = "BusinessPayment" | "SalaryPayment" | "PromotionPayment";

export type B2CConfig = DarajaConfig & {
  b2cShortcode: string;
  initiatorName: string;
  securityCredential: string;
  commandId: B2CCommand;
  resultUrl: string;
  timeoutUrl: string;
};

export const B2C_RESULT_PATH = "/api/payments/b2c/result";
export const B2C_TIMEOUT_PATH = "/api/payments/b2c/timeout";

/** Null when B2C isn't set up. Throws DarajaConfigError when it's set up wrongly (names variables, never values). */
export function b2cConfig(source: NodeJS.ProcessEnv = process.env): B2CConfig | null {
  if (!source.DARAJA_B2C_SHORTCODE?.trim()) return null;
  // Shares the consumer keys, environment, live-payments switch and callback token with STK Push.
  const base = darajaConfig(source);
  const missing = ["DARAJA_B2C_INITIATOR_NAME", "DARAJA_B2C_SECURITY_CREDENTIAL"].filter((k) => !source[k]?.trim());
  if (missing.length) throw new DarajaConfigError(`Missing M-Pesa B2C configuration: ${missing.join(", ")}`);
  const b2cShortcode = source.DARAJA_B2C_SHORTCODE.trim();
  if (!/^\d{5,8}$/.test(b2cShortcode)) throw new DarajaConfigError("DARAJA_B2C_SHORTCODE must be a 5–8 digit M-Pesa shortcode");
  const commandId = (source.DARAJA_B2C_COMMAND_ID || "BusinessPayment") as B2CCommand;
  if (!["BusinessPayment", "SalaryPayment", "PromotionPayment"].includes(commandId)) {
    throw new DarajaConfigError("DARAJA_B2C_COMMAND_ID must be BusinessPayment, SalaryPayment or PromotionPayment");
  }
  const origin = new URL(base.callbackUrl).origin;
  return {
    ...base,
    b2cShortcode,
    initiatorName: source.DARAJA_B2C_INITIATOR_NAME!.trim(),
    securityCredential: source.DARAJA_B2C_SECURITY_CREDENTIAL!.trim(),
    commandId,
    resultUrl: `${origin}${B2C_RESULT_PATH}/${base.callbackToken}`,
    timeoutUrl: `${origin}${B2C_TIMEOUT_PATH}/${base.callbackToken}`,
  };
}

export function b2cConfigStatus(): { state: "off" } | { state: "on"; env: B2CConfig["env"] } | { state: "error"; error: string } {
  try {
    const cfg = b2cConfig();
    return cfg ? { state: "on", env: cfg.env } : { state: "off" };
  } catch (err) {
    return { state: "error", error: (err as Error).message };
  }
}

export type B2CPaymentInput = {
  /** Ours, unique per request; M-Pesa echoes it in the result. */
  originatorId: string;
  amountKes: number;
  /** 2547XXXXXXXX / 2541XXXXXXXX */
  phone: string;
  remarks: string;
  occasion?: string;
};

/**
 * Asks M-Pesa to send money. Resolves when the request is accepted for processing
 * (the money hasn't moved yet: the result callback says whether it did).
 * Throws DarajaRejectedError (definitely not sent) or DarajaUncertainError (may have been).
 */
export async function b2cPayment(cfg: B2CConfig, input: B2CPaymentInput): Promise<{ conversationId: string; originatorConversationId: string }> {
  if (!Number.isInteger(input.amountKes) || input.amountKes < 10) throw new Error("B2C amount must be a whole number of KES, at least 10");
  if (!/^254[17]\d{8}$/.test(input.phone)) throw new Error("B2C phone must be in 2547XXXXXXXX format");
  const res = await authedPost(cfg, "/mpesa/b2c/v3/paymentrequest", {
    OriginatorConversationID: input.originatorId,
    InitiatorName: cfg.initiatorName,
    SecurityCredential: cfg.securityCredential,
    CommandID: cfg.commandId,
    Amount: input.amountKes,
    PartyA: cfg.b2cShortcode,
    PartyB: input.phone,
    Remarks: input.remarks.slice(0, 100),
    QueueTimeOutURL: cfg.timeoutUrl,
    ResultURL: cfg.resultUrl,
    Occasion: (input.occasion ?? "").slice(0, 100),
  });
  const j = res.json;
  if (res.status === 200 && j && String(j.ResponseCode) === "0") {
    if (typeof j.ConversationID !== "string" || !j.ConversationID) throw new DarajaUncertainError("Daraja accepted the B2C request without a ConversationID");
    return {
      conversationId: j.ConversationID,
      originatorConversationId: typeof j.OriginatorConversationID === "string" && j.OriginatorConversationID ? j.OriginatorConversationID : input.originatorId,
    };
  }
  if (res.status === 200 && j && j.ResponseCode !== undefined) {
    throw new DarajaRejectedError(String(j.ResponseDescription ?? "B2C request rejected").slice(0, 300), `response_${j.ResponseCode}`, 200);
  }
  const { code, message } = errorFields(j);
  if (code) throw new DarajaRejectedError(message ?? "B2C request rejected", code, res.status, res.status === 429 || BUSY_CODES.has(code));
  if (res.status === 429) throw new DarajaRejectedError("Too many requests to M-Pesa", "http_429", 429, true);
  if (res.status >= 400 && res.status < 500) throw new DarajaRejectedError(`B2C request rejected (HTTP ${res.status})`, `http_${res.status}`, res.status);
  throw new DarajaUncertainError(`Unreadable Daraja response (HTTP ${res.status})`);
}

export type B2CResult = {
  resultCode: string;
  resultDesc: string;
  originatorConversationId: string | null;
  conversationId: string | null;
  /** M-Pesa receipt on success. */
  transactionId: string | null;
  amountKes: number | null;
  /** "2547XXXXXXXX - JANE DOE" as registered with Safaricom. */
  receiverName: string | null;
};

const ID_RE = /^[A-Za-z0-9_.:-]{4,100}$/;

/** Parses a B2C Result or QueueTimeOut body: `{ Result: { ResultCode, ResultDesc, ..., ResultParameters: { ResultParameter: [...] } } }`. */
export function parseB2CResult(raw: string): { ok: true; result: B2CResult } | { ok: false; reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  const r = (json as { Result?: Record<string, unknown> })?.Result;
  if (!r || typeof r !== "object") return { ok: false, reason: "missing_Result" };
  const id = (v: unknown) => (typeof v === "string" && ID_RE.test(v) ? v : null);
  const originatorConversationId = id(r.OriginatorConversationID);
  const conversationId = id(r.ConversationID);
  if (!originatorConversationId && !conversationId) return { ok: false, reason: "missing_ids" };
  if ((typeof r.ResultCode !== "number" && typeof r.ResultCode !== "string") || !/^[A-Za-z0-9_.]{1,20}$/.test(String(r.ResultCode))) {
    return { ok: false, reason: "bad_ResultCode" };
  }

  const params = new Map<string, unknown>();
  const list = (r.ResultParameters as { ResultParameter?: unknown } | undefined)?.ResultParameter;
  for (const p of Array.isArray(list) ? list : list ? [list] : []) {
    if (p && typeof p === "object" && typeof (p as { Key?: unknown }).Key === "string") params.set((p as { Key: string }).Key, (p as { Value?: unknown }).Value);
  }
  const amount = params.has("TransactionAmount") ? Number(params.get("TransactionAmount")) : null;
  const receipt = id(r.TransactionID) ?? id(params.get("TransactionReceipt"));
  const resultCode = String(r.ResultCode);
  if (resultCode === "0" && (!receipt || !/^[A-Z0-9]{8,20}$/.test(receipt))) return { ok: false, reason: "success_without_receipt" };
  return {
    ok: true,
    result: {
      resultCode,
      resultDesc: typeof r.ResultDesc === "string" ? r.ResultDesc.slice(0, 300) : "",
      originatorConversationId,
      conversationId,
      transactionId: resultCode === "0" ? receipt : null,
      amountKes: amount !== null && Number.isFinite(amount) ? amount : null,
      receiverName: typeof params.get("ReceiverPartyPublicName") === "string" ? String(params.get("ReceiverPartyPublicName")).slice(0, 120) : null,
    },
  };
}
