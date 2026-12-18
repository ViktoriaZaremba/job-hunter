/**
 * Mint a personal API token for a user, by email (bootstrap / QA).
 *
 * Usage:
 *   npx tsx scripts/create-api-token.ts <email> [token name]
 *
 * Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in
 * .env.local and migration 020 applied. Writes only the SHA-256 hash to
 * api_tokens and prints the plaintext token ONCE to stdout. Store it
 * somewhere safe; it cannot be recovered. Revoke it on
 * /dashboard/api-tokens.
 *
 * Works on Node 20+: Realtime is never used here, so the client gets a stub
 * WebSocket transport instead of needing the "ws" package (supabase-js
 * otherwise refuses to start on Node < 22).
 */

import { config } from "dotenv";
// quiet: dotenv 17 otherwise prints a banner to stdout, which must carry
// only the token.
config({ path: ".env.local", quiet: true });

import { createClient } from "@supabase/supabase-js";
import {
  generateApiToken,
  MAX_ACTIVE_TOKENS_PER_USER,
  validateTokenName,
} from "../lib/api-tokens";

/** Stub WebSocket: realtime-js only instantiates it on connect, which we never do. */
class NoRealtimeTransport {
  constructor() {
    throw new Error("Realtime is not used by create-api-token");
  }
}

async function main() {
  const [email, ...nameParts] = process.argv.slice(2);
  if (!email) {
    console.error("Usage: npx tsx scripts/create-api-token.ts <email> [token name]");
    process.exit(1);
  }
  const nameCheck = validateTokenName(nameParts.join(" ") || "CLI token");
  if (!nameCheck.ok) {
    console.error(nameCheck.error);
    process.exit(1);
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (.env.local)");
    process.exit(1);
  }
  const sb = createClient(url, key, {
    auth: { persistSession: false },
    realtime: { transport: NoRealtimeTransport as any },
  });

  const { data: user, error: userErr } = await sb
    .from("users")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  if (userErr) throw userErr;
  if (!user) {
    console.error(`No user with email ${email}. Sign in to the app once first.`);
    process.exit(1);
  }

  const { count, error: countErr } = await sb
    .from("api_tokens")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .is("revoked_at", null);
  if (countErr) throw countErr;
  if ((count ?? 0) >= MAX_ACTIVE_TOKENS_PER_USER) {
    console.error(`User already has ${count} active tokens (max ${MAX_ACTIVE_TOKENS_PER_USER}). Revoke one first.`);
    process.exit(1);
  }

  const { token, hash, prefix } = generateApiToken();
  const { data: row, error } = await sb
    .from("api_tokens")
    .insert({ user_id: user.id, name: nameCheck.name, token_hash: hash, token_prefix: prefix })
    .select("id")
    .single();
  if (error) throw error;

  console.error(`Created token "${nameCheck.name}" (id ${row.id}, prefix ${prefix}) for ${email}.`);
  console.error("Copy it now, it is not stored anywhere:");
  // stdout carries only the token, so `TOKEN=$(npx tsx ...)` works.
  console.log(token);
}

main().catch((e) => {
  console.error("Failed:", e?.message ?? e);
  process.exit(1);
});
