/**
 * Env parsing. Runs ONCE at boot and exposes a typed `config` object.
 *
 * Convention: nothing else in the codebase reads `process.env` directly.
 * All consumers import `config` from here. See coding-standards.md § env.
 *
 * If any required var is missing or malformed, the process exits with code 1
 * BEFORE Express starts. We'd rather fail loud at boot than serve traffic
 * with a half-functional server (coding-standards.md § error handling).
 */

import { config as dotenvConfig } from 'dotenv';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Resolve workspace root — this file lives at apps/server/src/config/index.ts,
// so three levels up is the workspace root where .env lives.
const here = fileURLToPath(new URL('.', import.meta.url));
const envPath = resolve(here, '../../../../.env');
dotenvConfig({ path: envPath });

const EnvSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
  PORT: z.coerce.number().int().positive().default(4000),

  // 32-byte hex = 64 chars; also accept arbitrary 32+ char strings during dev
  SHARED_SECRET: z
    .string()
    .min(32, 'SHARED_SECRET must be at least 32 characters'),

  DATABASE_URL: z
    .string()
    .url()
    .refine((v) => v.startsWith('postgres'), {
      message: 'DATABASE_URL must be a postgres:// or postgresql:// URL',
    }),

  // Google OAuth (Gmail) + Gemini
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REDIRECT_URI: z.string().url(),
  GEMINI_API_KEY: z.string().min(1),

  // Encryption key for Gmail OAuth tokens at rest (D2 — tokens never stored
  // plaintext). 32-byte hex = 64 chars → AES-256. Generate once with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  // Separate from SHARED_SECRET so rotating one doesn't invalidate the other.
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .length(64, 'TOKEN_ENCRYPTION_KEY must be 64 hex chars (32 bytes)')
    .regex(/^[0-9a-fA-F]+$/, 'TOKEN_ENCRYPTION_KEY must be hex'),

  // Discovery
  SERPAPI_API_KEY: z.string().min(1),

  // Email finder — Snov.io (OAuth2 client credentials, not a single API key).
  // Both optional at the schema level so you can run the server without Snov
  // configured (SnovFinder won't register, PatternHeuristicFinder covers).
  // Treat empty string the same as missing — allows `KEY=` in .env.
  SNOV_CLIENT_ID: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(1).optional(),
  ),
  SNOV_CLIENT_SECRET: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(1).optional(),
  ),

  // Email verifier
  REOON_API_KEY: z.string().min(1),

  // LLM-based discovery (R&D phase — one of these is picked after live comparison).
  // Both optional at the schema level: Gemini uses GEMINI_API_KEY above,
  // OpenAI requires its own key. Treat empty string as missing so a user
  // without an OpenAI account can still boot.
  OPENAI_API_KEY: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(1).optional(),
  ),

  // LinkedIn MCP server checkout directory (D11). Optional: when missing,
  // every LinkedIn automation feature no-ops and the manual Queue flow is
  // the only write path. The server is spawned as
  //   uv run --directory <LINKEDIN_MCP_DIR> -m linkedin_mcp_server
  LINKEDIN_MCP_DIR: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(1).optional(),
  ),
});

export type Config = z.infer<typeof EnvSchema>;

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error(
    '❌ Env validation failed:\n',
    JSON.stringify(parsed.error.flatten().fieldErrors, null, 2),
  );
  // eslint-disable-next-line no-console
  console.error(
    `\n   Expected to load env from: ${envPath}\n   See .env.example for the complete list.\n`,
  );
  process.exit(1);
}

export const config: Config = parsed.data;
