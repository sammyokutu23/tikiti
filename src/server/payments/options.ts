import { env } from "@/lib/env";
import { darajaConfigStatus } from "./providers/daraja/config";
import { paybillConfigStatus } from "./providers/paybill";

export type MethodMode = "simulated" | "sandbox" | "live" | "manual" | "unavailable";

/** What the checkout page may offer, without exposing any configuration values. */
export async function checkoutPaymentModes(): Promise<{ mpesa: MethodMode; card: MethodMode }> {
  let mpesa: MethodMode = "unavailable";
  if (env.mpesaProvider === "mock") mpesa = "simulated";
  else if (env.mpesaProvider === "daraja") {
    const s = darajaConfigStatus();
    mpesa = s.ok ? (s.env === "production" ? "live" : "sandbox") : "unavailable";
  }
  else if (env.mpesaProvider === "paybill") mpesa = (await paybillConfigStatus()).ok ? "manual" : "unavailable";
  const card: MethodMode = env.cardProvider === "mock" ? "simulated" : "unavailable";
  return { mpesa, card };
}
