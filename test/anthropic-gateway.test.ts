/**
 * Databricks AI Gateway support for the native-anthropic recipe
 * (src/core/ai/anthropic-gateway.ts).
 *
 * Pins:
 *   - resolveAnthropicGateway returns null with NO gateway env (→ the caller
 *     keeps classic api.anthropic.com + x-api-key, unchanged).
 *   - ANTHROPIC_BASE_URL (env) or provider_base_urls.anthropic (config) enables
 *     it; the AI-SDK base gets a trailing /v1 (idempotent), the official-SDK
 *     base stays as configured.
 *   - The fetch wrapper strips x-api-key, sets Authorization: Bearer from a
 *     FRESH token read (file re-read per request → rotation-safe), and merges
 *     ANTHROPIC_CUSTOM_HEADERS.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCustomHeaders,
  readGatewayToken,
  resolveAnthropicGateway,
} from '../src/core/ai/anthropic-gateway.ts';
import type { AIGatewayConfig } from '../src/core/ai/types.ts';

function cfg(env: Record<string, string | undefined>, base_urls?: Record<string, string>): AIGatewayConfig {
  return { base_urls, env };
}

const tmpDirs: string[] = [];
function writeTokenFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-gw-'));
  tmpDirs.push(dir);
  const p = join(dir, 'gateway-token');
  writeFileSync(p, contents);
  return p;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('resolveAnthropicGateway', () => {
  test('returns null when no base URL is configured', () => {
    expect(resolveAnthropicGateway(cfg({}))).toBeNull();
    expect(resolveAnthropicGateway(cfg({ ANTHROPIC_API_KEY: 'sk-ant-xxx' }))).toBeNull();
  });

  test('enabled by ANTHROPIC_BASE_URL env; AI-SDK base gets /v1', () => {
    const gw = resolveAnthropicGateway(
      cfg({ ANTHROPIC_BASE_URL: 'https://host/ai-gateway/anthropic/' }),
    );
    expect(gw).not.toBeNull();
    expect(gw!.baseURL).toBe('https://host/ai-gateway/anthropic'); // trailing slash trimmed
    expect(gw!.aiSdkBaseURL).toBe('https://host/ai-gateway/anthropic/v1');
  });

  test('/v1 append is idempotent', () => {
    const gw = resolveAnthropicGateway(cfg({ ANTHROPIC_BASE_URL: 'https://host/x/v1' }));
    expect(gw!.aiSdkBaseURL).toBe('https://host/x/v1');
  });

  test('provider_base_urls.anthropic (config) also enables it and wins over env', () => {
    const gw = resolveAnthropicGateway(
      cfg({ ANTHROPIC_BASE_URL: 'https://env-host/a' }, { anthropic: 'https://cfg-host/a' }),
    );
    expect(gw!.baseURL).toBe('https://cfg-host/a');
  });

  test('fetch wrapper sets Bearer from the token file, strips x-api-key, adds custom headers', async () => {
    const tokenFile = writeTokenFile('tok-1\n');
    const gw = resolveAnthropicGateway(
      cfg({
        ANTHROPIC_BASE_URL: 'https://host/ai-gateway/anthropic',
        ANTHROPIC_AUTH_TOKEN_FILE: tokenFile,
        ANTHROPIC_CUSTOM_HEADERS:
          'x-databricks-use-coding-agent-mode: true\nDatabricks-Ai-Gateway-Request-Tags: {"source": "csm"}',
      }),
    )!;

    const orig = globalThis.fetch;
    let captured: Headers | undefined;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      captured = new Headers(init?.headers);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      await gw.fetch('https://host/ai-gateway/anthropic/v1/messages', {
        headers: { 'x-api-key': 'sk-ant-should-be-stripped', 'content-type': 'application/json' },
      });
    } finally {
      globalThis.fetch = orig;
    }

    expect(captured!.get('authorization')).toBe('Bearer tok-1');
    expect(captured!.has('x-api-key')).toBe(false);
    expect(captured!.get('x-databricks-use-coding-agent-mode')).toBe('true');
    expect(captured!.get('Databricks-Ai-Gateway-Request-Tags')).toBe('{"source": "csm"}');
    expect(captured!.get('content-type')).toBe('application/json'); // untouched
  });

  test('token is re-read per request (rotation-safe)', async () => {
    const tokenFile = writeTokenFile('tok-1');
    const gw = resolveAnthropicGateway(
      cfg({ ANTHROPIC_BASE_URL: 'https://host/a', ANTHROPIC_AUTH_TOKEN_FILE: tokenFile }),
    )!;

    const orig = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('authorization') ?? '');
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      await gw.fetch('https://host/a/v1/messages', {});
      writeFileSync(tokenFile, 'tok-2'); // rotate on disk
      await gw.fetch('https://host/a/v1/messages', {});
    } finally {
      globalThis.fetch = orig;
    }
    expect(seen).toEqual(['Bearer tok-1', 'Bearer tok-2']);
  });
});

describe('readGatewayToken', () => {
  test('prefers the token file, trimmed', () => {
    const p = writeTokenFile('  file-token  \n');
    expect(readGatewayToken({ ANTHROPIC_AUTH_TOKEN_FILE: p, ANTHROPIC_AUTH_TOKEN: 'literal' })).toBe(
      'file-token',
    );
  });

  test('falls back to the literal token when the file is missing/empty', () => {
    expect(
      readGatewayToken({ ANTHROPIC_AUTH_TOKEN_FILE: '/no/such/file', ANTHROPIC_AUTH_TOKEN: 'literal' }),
    ).toBe('literal');
    const empty = writeTokenFile('   ');
    expect(readGatewayToken({ ANTHROPIC_AUTH_TOKEN_FILE: empty, ANTHROPIC_AUTH_TOKEN: 'literal' })).toBe(
      'literal',
    );
  });

  test('returns null when nothing is configured', () => {
    expect(readGatewayToken({})).toBeNull();
  });
});

describe('parseCustomHeaders', () => {
  test('parses newline-separated "Name: value" lines', () => {
    expect(
      parseCustomHeaders('A: 1\nB:  two words  \nmalformed-no-colon\n: no-name\nC:'),
    ).toEqual({ A: '1', B: 'two words', C: '' });
  });

  test('empty/undefined → {}', () => {
    expect(parseCustomHeaders(undefined)).toEqual({});
    expect(parseCustomHeaders('')).toEqual({});
  });
});
