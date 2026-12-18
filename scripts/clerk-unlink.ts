/**
 * One-time step when moving from Clerk test keys to live keys. A live Clerk instance
 * gives everyone a new user id, so accounts still tied to their old id can't sign in.
 * This clears the old ids; each person is linked again by verified email the next
 * time they sign in (src/server/auth/identity.ts). Roles, bookings and tickets stay.
 *
 * Run it AFTER the site is deployed with the live keys; otherwise people are linked
 * straight back to their old ids.
 *
 * Usage: npx tsx scripts/clerk-unlink.ts             (counts only, changes nothing)
 *        npx tsx scripts/clerk-unlink.ts --confirm   (clears the links)
 * Uses SUPABASE_DATABASE_URL, else DATABASE_URL.
 */
import "dotenv/config";
import { Pool } from "pg";
import { poolConfig } from "../src/db/connection";

async function main() {
  const url = process.env.SUPABASE_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("Database URL not set");
  const pool = new Pool(poolConfig(url, 1));
  try {
    const { rows } = await pool.query("select role, count(*)::int as linked from users where clerk_user_id is not null group by role order by role");
    console.log(`Linked accounts on ${new URL(url).hostname}:`, rows);
    if (!process.argv.includes("--confirm")) return console.log("Nothing changed. Add --confirm to clear these links.");
    const res = await pool.query("update users set clerk_user_id = null, updated_at = now() where clerk_user_id is not null");
    console.log(`Cleared ${res.rowCount} links. Everyone is linked again at their next sign-in.`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
