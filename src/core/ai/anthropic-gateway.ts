import { readFileSync } from 'node:fs';
import type { AIGatewayConfig } from './types.ts';

/**
 * Databricks AI Gateway support for the `native-anthropic` recipe.
 *
 * gbrain's Anthropic provider (`@ai-sdk/anthropic`) speaks the Anthropic wire
 * format and, by default, sends `x-api-key` to `api.anthropic.com`. A Databricks
 * AI Gateway exposes an Anthropic-compatible surface at
 * `<workspace>/ai-gateway/anthropic` that instead wants
 * `Authorization: Bearer <workspace-token>` plus tracking headers. This module
 * lets the Anthropic recipe target that gateway purely from env/config, with NO
 * behavior change when the gateway env is absent (→ classic api.anthropic.com +
 * x-api-key, byte-identical to before).
 *
 * Recognized configuration (all optional; a base URL is what enables it):
 *   - base URL: `provider_base_urls.anthropic` (config) or `ANTHROPIC_BASE_URL`
 *               (env). The value follows the OFFICIAL `@anthropic-ai/sdk`
 *               convention (that SDK appends `/v1/messages`), e.g.
 *               `https://<host>/ai-gateway/anthropic`.
 *   - auth:     `ANTHROPIC_AUTH_TOKEN_FILE` — a path to a file holding a BARE
 *               bearer token, re-read on EVERY request so a rotating token is
 *               always fresh (model clients are cached for a process's whole
 *               life, so a token captured at construction would go stale) — or
 *               `ANTHROPIC_AUTH_TOKEN`, a literal bearer token.
 *   - headers:  `ANTHROPIC_CUSTOM_HEADERS` — newline-separated `Name: value`
 *               lines (e.g. Databricks' `x-databricks-use-coding-agent-mode`
 *               and `Databricks-Ai-Gateway-Request-Tags`).
 *
 * The returned `fetch` wrapper strips any `x-api-key` the SDK added, sets
 * `Authorization: Bearer` from the freshly-resolved token, and merges the
 * custom headers — so it works for both the AI-SDK provider and the official
 * `@anthropic-ai/sdk` (the subagent loop), which differ only in the URL path
 * they append (hence the two base-URL forms exposed below).
 */

/**
 * `@ai-sdk/anthropic`'s `fetch` option is `typeof globalThis.fetch`, which under
 * Bun also carries a `preconnect` member — so the wrapper below delegates that
 * to keep it assignable (rather than casting the property away).
 */
export type GatewayFetch = typeof fetch;

export interface AnthropicGatewayOptions {
  /**
   * Base URL in the OFFICIAL `@anthropic-ai/sdk` convention (that SDK appends
   * `/v1/messages`). Exactly the configured value, trailing slash trimmed.
   */
  baseURL: string;
  /**
   * Base URL for `@ai-sdk/anthropic`, which appends `/messages` — so it needs a
   * trailing `/v1`. Derived from {@link baseURL} (idempotent if it already ends
   * in `/v1`).
   */
  aiSdkBaseURL: string;
  /** fetch wrapper: injects Bearer auth (fresh per request) + custom headers. */
  fetch: GatewayFetch;
  /** Parsed custom headers (for the official SDK's `defaultHeaders`). */
  headers: Record<string, string>;
}

/** Parse `ANTHROPIC_CUSTOM_HEADERS` (`Name: value` per line) into a record. */
export function parseCustomHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const line of raw.split('\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim();
    if (!name) continue;
    out[name] = line.slice(idx + 1).trim();
  }
  return out;
}

/**
 * Resolve a fresh bearer token: prefer `ANTHROPIC_AUTH_TOKEN_FILE` (re-read on
 * every call — the file is kept current by an external refresher), else the
 * literal `ANTHROPIC_AUTH_TOKEN`. Returns null when neither is set/readable.
 */
export function readGatewayToken(env: Record<string, string | undefined>): string | null {
  const file = env.ANTHROPIC_AUTH_TOKEN_FILE;
  if (file) {
    try {
      const tok = readFileSync(file, 'utf8').trim();
      if (tok) return tok;
    } catch {
      /* fall through to the literal token */
    }
  }
  const literal = env.ANTHROPIC_AUTH_TOKEN;
  return literal && literal.trim() ? literal.trim() : null;
}

/**
 * Build gateway options for the Anthropic recipe, or `null` when no gateway base
 * URL is configured (→ caller keeps the classic api.anthropic.com + x-api-key
 * path, unchanged).
 */
export function resolveAnthropicGateway(cfg: AIGatewayConfig): AnthropicGatewayOptions | null {
  const configured = cfg.base_urls?.['anthropic'] ?? cfg.env.ANTHROPIC_BASE_URL;
  if (!configured) return null;
  const baseURL = configured.replace(/\/+$/, '');
  const aiSdkBaseURL = /\/v1$/.test(baseURL) ? baseURL : `${baseURL}/v1`;
  const headers = parseCustomHeaders(cfg.env.ANTHROPIC_CUSTOM_HEADERS);
  const gatewayFetch: GatewayFetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const nextInit: RequestInit = init ? { ...init } : {};
      const h = new Headers(nextInit.headers);
      h.delete('x-api-key');
      const token = readGatewayToken(cfg.env);
      if (token) h.set('Authorization', `Bearer ${token}`);
      for (const [name, value] of Object.entries(headers)) h.set(name, value);
      nextInit.headers = h;
      return fetch(input, nextInit);
    },
    { preconnect: globalThis.fetch.preconnect.bind(globalThis.fetch) },
  );
  return { baseURL, aiSdkBaseURL, fetch: gatewayFetch, headers };
}
