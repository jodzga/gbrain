/**
 * Scope-filtered recall — threading + leak-completeness guards.
 *
 * The header→ctx→SQL path mirrors the proven `takesHoldersAllowList` /
 * source-isolation seam end-to-end. These tests pin:
 *   (a) the pure `buildMemoryScopeClause` SQL builder (predicate shape + fail-open);
 *   (b) `cacheScopeKey` folds the viewer id (no cross-viewer semantic-cache leak);
 *   (c) SOURCE-level leak-completeness: every producer in BOTH engines wires
 *       the memory-scope clause, and the hybrid drop-point + op handlers +
 *       dispatch + http transport thread the viewer id.
 *
 * (a)/(b) are exercised at runtime; (c) is a static source guard — the same
 * discipline `postgres-engine.test.ts` uses to lock the pooled-connection fix,
 * so the parity holds even where a live Postgres isn't available locally.
 */

import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { buildMemoryScopeClause } from '../../src/core/search/sql-ranking.ts';
import { cacheScopeKey } from '../../src/core/search/hybrid.ts';

const SRC = (rel: string) => readFileSync(join(import.meta.dir, '..', '..', 'src', rel), 'utf-8');

describe('buildMemoryScopeClause — predicate shape + fail-open', () => {
  test('absent viewer ⇒ empty fragment (byte-identical / fail-open)', () => {
    expect(buildMemoryScopeClause(null)).toBe('');
    expect(buildMemoryScopeClause(undefined as unknown as null)).toBe('');
  });

  test('present viewer ⇒ scopes only agent-insight/*, shares org+project, owner-gates agent', () => {
    const clause = buildMemoryScopeClause('$7');
    // Only agent-insight pages are constrained.
    expect(clause).toContain("p.slug NOT LIKE 'agent-insight/%'");
    // org + project are shared to all viewers.
    expect(clause).toContain("p.frontmatter->>'memory_scope' IN ('org','project')");
    // agent-scope is owner-only, keyed on the viewer bind param; an absent/empty mark counts as agent.
    expect(clause).toContain("COALESCE(NULLIF(p.frontmatter->>'memory_scope', ''), 'agent') = 'agent'");
    expect(clause).toContain("p.slug LIKE 'agent-insight/' || $7 || '/%'");
    // Uses the caller-supplied bind placeholder (parameterized, not inlined).
    expect(clause).toContain('$7');
    expect(clause.startsWith('AND (')).toBe(true);
  });

  test('honors a custom page alias', () => {
    const clause = buildMemoryScopeClause('$2', 'pg');
    expect(clause).toContain("pg.slug NOT LIKE 'agent-insight/%'");
    expect(clause).toContain("pg.frontmatter->>'memory_scope'");
  });
});

describe('cacheScopeKey — viewer folded in (no cross-viewer cache leak)', () => {
  test('absent viewer ⇒ key unchanged (back-compat)', () => {
    expect(cacheScopeKey({ sourceId: 'default' })).toBe('default');
    expect(cacheScopeKey(undefined)).toBe('default');
    expect(cacheScopeKey({ sourceIds: ['a', 'b'] })).toBe('__set__:a,b');
  });

  test('present viewer ⇒ distinct key per viewer', () => {
    const a = cacheScopeKey({ sourceId: 'default', viewerAgentId: 'agent-a' });
    const b = cacheScopeKey({ sourceId: 'default', viewerAgentId: 'agent-b' });
    const none = cacheScopeKey({ sourceId: 'default' });
    expect(a).not.toBe(b);
    expect(a).not.toBe(none);
    expect(b).not.toBe(none);
  });
});

describe('SearchOpts.viewerAgentId is a declared field', () => {
  test('types.ts declares viewerAgentId on SearchOpts', () => {
    const types = SRC('core/types.ts');
    expect(types).toMatch(/viewerAgentId\?\s*:\s*string/);
  });
});

describe('leak-completeness — every producer wires the memory-scope clause', () => {
  const pg = SRC('core/postgres-engine.ts');
  const pglite = SRC('core/pglite-engine.ts');

  test('postgres-engine imports + calls buildMemoryScopeClause', () => {
    expect(pg).toContain('buildMemoryScopeClause');
    // once per producer: searchKeyword, searchKeywordChunks, searchVector
    const calls = pg.match(/buildMemoryScopeClause\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  test('pglite-engine imports + calls buildMemoryScopeClause', () => {
    expect(pglite).toContain('buildMemoryScopeClause');
    // searchKeyword, searchKeywordChunks, searchVector, + CJK fallback path
    const calls = pglite.match(/buildMemoryScopeClause\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  test('both engines reference opts.viewerAgentId in each producer', () => {
    for (const src of [pg, pglite]) {
      const refs = src.match(/viewerAgentId/g) ?? [];
      // one push per producer at minimum
      expect(refs.length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('leak-completeness — hybrid drop-point + op/dispatch/http threading', () => {
  test('hybrid.ts field-pick + cacheScopeKey thread viewerAgentId', () => {
    const hybrid = SRC('core/search/hybrid.ts');
    // The explicit searchOpts rebuild (the documented drop-point) must carry it.
    expect(hybrid).toMatch(/viewerAgentId:\s*opts\?\.viewerAgentId/);
    // cacheScopeKey signature accepts it.
    expect(hybrid).toMatch(/viewerAgentId\?\s*:\s*string/);
  });

  test('operations.ts: OperationContext carries viewerAgentId and query/search thread it', () => {
    const ops = SRC('core/operations.ts');
    expect(ops).toMatch(/viewerAgentId\?\s*:\s*string/);
    // threaded into hybridSearchCached opts + keyword-only + image searchVector
    const refs = ops.match(/viewerAgentId/g) ?? [];
    expect(refs.length).toBeGreaterThanOrEqual(4);
  });

  test('dispatch.ts: DispatchOpts + buildOperationContext thread viewerAgentId', () => {
    const dispatch = SRC('mcp/dispatch.ts');
    expect(dispatch).toMatch(/viewerAgentId\?\s*:\s*string/);
    expect(dispatch).toMatch(/viewerAgentId:\s*opts\.viewerAgentId/);
  });

  test('http-transport.ts (superseded transport) reads X-Gbrain-Agent-Id and threads it into dispatch', () => {
    const http = SRC('mcp/http-transport.ts');
    expect(http.toLowerCase()).toContain('x-gbrain-agent-id');
    expect(http).toContain('viewerAgentId');
  });

  // Regression guard for the 8cbfed0 gap: `gbrain serve --http` runs the OAuth
  // server in commands/serve-http.ts (see serve.ts: "--http dispatches to the
  // full OAuth 2.1 server (serve-http.ts) ... startHttpTransport ... superseded"),
  // NOT mcp/http-transport.ts. The original wave wired every layer EXCEPT this
  // one, so viewerAgentId was always undefined at runtime → filter inert. This
  // pins the header read + threading in the transport `serve --http` actually runs.
  test('serve-http.ts (the OAuth server `serve --http` runs) reads X-Gbrain-Agent-Id and threads it into its dispatch call', () => {
    const sh = SRC('commands/serve-http.ts');
    expect(sh.toLowerCase()).toContain('x-gbrain-agent-id');
    // Resolves the viewer id from BOTH the header and the `?agentId=` query
    // fallback (codex clients that can't set a header) via the shared helper.
    expect(sh).toContain('resolveViewerAgentId(');
    // The viewer id must be carried INTO the dispatchToolCall opts (not merely
    // computed and dropped): scan each dispatchToolCall(...) opts block.
    const dispatchCalls = sh.match(/dispatchToolCall\([\s\S]*?\n {8}\}\);/g) ?? [];
    expect(dispatchCalls.length).toBeGreaterThanOrEqual(1);
    expect(dispatchCalls.some((c) => c.includes('viewerAgentId'))).toBe(true);
  });
});

describe('project-opt-in future seam is documented as a TODO', () => {
  test('sql-ranking.ts records the per-project subsetting TODO', () => {
    const ranking = SRC('core/search/sql-ranking.ts');
    expect(ranking.toLowerCase()).toContain('todo');
    expect(ranking.toLowerCase()).toContain('project');
  });
});
