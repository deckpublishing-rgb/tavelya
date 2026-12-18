// Supabase Edge Function: marketing-upload
// Deploy with JWT verification OFF (the function checks admins and upload tokens itself):
//   supabase functions deploy marketing-upload --no-verify-jwt
// See MARKETING-PIPELINE.md for the secrets it needs.

import { configFromEnv, createHandler } from "./handler.ts";

const handle = createHandler(configFromEnv((k) => Deno.env.get(k)), {
  fetch: (...a) => fetch(...a),
  now: () => new Date(),
  uuid: () => crypto.randomUUID(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (e) => console.log(JSON.stringify(e)),
});

Deno.serve(handle);
