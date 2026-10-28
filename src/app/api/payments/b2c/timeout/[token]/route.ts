import { rateLimit } from "@/lib/rate-limit";
import { receivePayoutCallback } from "@/server/resale/payout-callback";

/**
 * M-Pesa B2C QueueTimeOutURL: a seller payout expired in M-Pesa's queue.
 * Registered automatically with each payout request as {origin}/api/payments/b2c/timeout/{DARAJA_CALLBACK_TOKEN}.
 */
export async function POST(req: Request, ctx: RouteContext<"/api/payments/b2c/timeout/[token]">) {
  const { token } = await ctx.params;
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;
  if (!rateLimit(`mpesa-b2c:${ip ?? "local"}`, 300, 60_000).ok) {
    return Response.json({ ResultCode: 1, ResultDesc: "Rate limited" }, { status: 429 });
  }
  const body = await req.text();
  if (body.length > 16_000) return Response.json({ ResultCode: 1, ResultDesc: "Payload too large" }, { status: 413 });
  try {
    const res = await receivePayoutCallback(body, { token, ip, source: "timeout" });
    return Response.json(res.body, { status: res.status });
  } catch (err) {
    console.error("[mpesa-b2c] timeout callback error:", (err as Error).name);
    return Response.json({ ResultCode: 1, ResultDesc: "Temporary error" }, { status: 500 });
  }
}
