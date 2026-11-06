/**
 * Scope-filtered recall — engine-level visibility matrix + leak-completeness.
 *
 * Feature: agent-memory pages (slug prefix `agent-insight/`) are scoped by a
 * server-derived viewer identity (`SearchOpts.viewerAgentId`, set from the
 * non-spoofable `X-Gbrain-Agent-Id` request header). An `agent-insight/*` page
 * is visible to viewer V iff:
 *   - frontmatter.memory_scope ∈ {org, project}  (shared to all viewers), OR
 *   - frontmatter.memory_scope = agent  AND  slug LIKE 'agent-insight/<V>/%'
 *     (owner-only), OR
 *   - frontmatter.memory_scope is ABSENT (or empty)  AND  slug LIKE 'agent-insight/<V>/%'
 *     (an unmarked page is private to the owner its slug names).
 * An unrecognized memory_scope value is hidden from every identified viewer.
 * Non-`agent-insight/` pages are NEVER filtered. Absent viewer ⇒ no filter
 * (byte-identical to pre-feature behavior — the fail-open contract).
 *
 * These tests run against a real in-memory PGLite so they exercise the actual
 * SQL predicate in EACH producer (keyword, keyword-chunks, vector, image-vector).
 * The postgres engine mirrors the identical `buildMemoryScopeClause` fragment
 * (see scope-filter-threading.test.ts for the source-level parity guard; live
 * Postgres coverage runs under `bun run test:e2e` when DATABASE_URL is set).
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { readContentChunksEmbeddingDim } from '../../src/core/embedding-dim-check.ts';
import type { ChunkInput } from '../../src/core/types.ts';

let engine: PGLiteEngine;
let DIM = 0;

/** Unit vector with cosine `cos` against basis direction 0. */
function gradedEmb(cos: number, otherDim: number): Float32Array {
  const e = new Float32Array(DIM);
  e[0] = cos;
  e[otherDim % DIM] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return e;
}
function basis0(): Float32Array {
  const e = new Float32Array(DIM);
  e[0] = 1.0;
  return e;
}

const QWORD = 'widgettopic';

// Seeds: 4 agent-insight pages spanning all three scopes for two owners +
// 1 ordinary page. Every chunk carries QWORD so keyword FTS matches all.
const SEEDS: Array<{ slug: string; scope?: string; cos: number; other: number }> = [
  { slug: 'agent-insight/agent-a/private', scope: 'agent', cos: 0.95, other: 10 },
  { slug: 'agent-insight/agent-b/private', scope: 'agent', cos: 0.94, other: 11 },
  { slug: 'agent-insight/agent-a/team', scope: 'org', cos: 0.93, other: 12 },
  { slug: 'agent-insight/agent-b/proj', scope: 'project', cos: 0.92, other: 13 },
  { slug: 'wiki/general-knowledge', cos: 0.91, other: 14 }, // non-agent-insight
  // No memory_scope mark at all — what an agent's own `put_page` writes when it omits the mark.
  { slug: 'agent-insight/agent-a/unmarked', cos: 0.9, other: 15 },
  // An empty mark is treated as no mark.
  { slug: 'agent-insight/agent-b/blank', scope: '', cos: 0.89, other: 16 },
  // An unrecognized mark is NOT a scope: fail closed for every identified viewer.
  { slug: 'agent-insight/agent-a/odd', scope: 'secret', cos: 0.88, other: 17 },
];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const probe = await readContentChunksEmbeddingDim(engine);
  if (!probe.exists || probe.dims === null) {
    throw new Error('content_chunks.embedding column missing after initSchema');
  }
  DIM = probe.dims;

  for (const s of SEEDS) {
    await engine.putPage(s.slug, {
      type: 'note',
      title: s.slug,
      compiled_truth: `${QWORD} body for ${s.slug}`,
      timeline: '',
      ...(s.scope !== undefined ? { frontmatter: { memory_scope: s.scope } } : {}),
    });
    await engine.upsertChunks(s.slug, [
      {
        chunk_index: 0,
        chunk_text: `${QWORD} appears here for ${s.slug}`,
        chunk_source: 'compiled_truth',
        embedding: gradedEmb(s.cos, s.other),
        token_count: 6,
      },
    ] satisfies ChunkInput[]);
  }
});

afterAll(async () => {
  await engine.disconnect();
}, 30_000);

const ALL = SEEDS.map(s => s.slug).sort();
const SHARED_AND_ORDINARY = [
  'agent-insight/agent-a/team', // org
  'agent-insight/agent-b/proj', // project
  'wiki/general-knowledge', // non-agent-insight
];

// Run the visibility matrix through each page-grain producer.
type Runner = (opts: Record<string, unknown>) => Promise<{ slug: string }[]>;
const producers: Array<{ name: string; run: Runner }> = [
  { name: 'searchKeyword', run: (o) => engine.searchKeyword(QWORD, { limit: 50, ...o }) },
  { name: 'searchKeywordChunks', run: (o) => engine.searchKeywordChunks(QWORD, { limit: 50, ...o }) },
  { name: 'searchVector', run: (o) => engine.searchVector(basis0(), { limit: 50, detail: 'high', ...o }) },
];

describe('scope-filtered recall — visibility matrix (all producers, pglite)', () => {
  for (const p of producers) {
    describe(p.name, () => {
      test('absent viewer ⇒ no filter (back-compat: every page visible)', async () => {
        const slugs = (await p.run({})).map(r => r.slug).sort();
        expect(slugs).toEqual(ALL);
      });

      test('viewer agent-a sees own agent-scope + all shared + ordinary; NOT agent-b private', async () => {
        const slugs = new Set((await p.run({ viewerAgentId: 'agent-a' })).map(r => r.slug));
        expect(slugs.has('agent-insight/agent-a/private')).toBe(true); // own agent
        expect(slugs.has('agent-insight/agent-a/team')).toBe(true); // org shared
        expect(slugs.has('agent-insight/agent-b/proj')).toBe(true); // project shared
        expect(slugs.has('wiki/general-knowledge')).toBe(true); // non-agent-insight
        expect(slugs.has('agent-insight/agent-b/private')).toBe(false); // B's owner-only
      });

      test('viewer agent-b sees own agent-scope + all shared + ordinary; NOT agent-a private', async () => {
        const slugs = new Set((await p.run({ viewerAgentId: 'agent-b' })).map(r => r.slug));
        expect(slugs.has('agent-insight/agent-b/private')).toBe(true);
        expect(slugs.has('agent-insight/agent-a/team')).toBe(true);
        expect(slugs.has('agent-insight/agent-b/proj')).toBe(true);
        expect(slugs.has('wiki/general-knowledge')).toBe(true);
        expect(slugs.has('agent-insight/agent-a/private')).toBe(false);
      });

      test('a third viewer sees NEITHER agent-scope private, but all shared + ordinary', async () => {
        const slugs = new Set((await p.run({ viewerAgentId: 'agent-c' })).map(r => r.slug));
        expect(slugs.has('agent-insight/agent-a/private')).toBe(false);
        expect(slugs.has('agent-insight/agent-b/private')).toBe(false);
        for (const s of SHARED_AND_ORDINARY) expect(slugs.has(s)).toBe(true);
      });

      test('an UNMARKED page is private to the owner its slug names (never hidden from its owner)', async () => {
        const a = new Set((await p.run({ viewerAgentId: 'agent-a' })).map(r => r.slug));
        const b = new Set((await p.run({ viewerAgentId: 'agent-b' })).map(r => r.slug));
        const c = new Set((await p.run({ viewerAgentId: 'agent-c' })).map(r => r.slug));
        expect(a.has('agent-insight/agent-a/unmarked')).toBe(true); // its owner
        expect(b.has('agent-insight/agent-a/unmarked')).toBe(false); // another agent
        expect(c.has('agent-insight/agent-a/unmarked')).toBe(false);
        expect(b.has('agent-insight/agent-b/blank')).toBe(true); // an empty mark = unmarked
        expect(a.has('agent-insight/agent-b/blank')).toBe(false);
      });

      test('an unrecognized memory_scope is hidden from every identified viewer, owner included', async () => {
        for (const v of ['agent-a', 'agent-b', 'agent-c']) {
          const slugs = new Set((await p.run({ viewerAgentId: v })).map(r => r.slug));
          expect(slugs.has('agent-insight/agent-a/odd')).toBe(false);
        }
      });
    });
  }
});

describe('scope-filtered recall — image-vector producer (embedding_image path)', () => {
  let imgEngine: PGLiteEngine;
  const IMG_DIM = 1024;
  function imgVec(cos: number, other: number): Float32Array {
    const e = new Float32Array(IMG_DIM);
    e[0] = cos;
    e[other % IMG_DIM] = Math.sqrt(Math.max(0, 1 - cos * cos));
    return e;
  }

  beforeAll(async () => {
    imgEngine = new PGLiteEngine();
    await imgEngine.connect({});
    await imgEngine.initSchema();
    const imgSeeds = [
      { slug: 'agent-insight/agent-a/photo', scope: 'agent', cos: 0.95, other: 3 },
      { slug: 'agent-insight/agent-b/photo', scope: 'agent', cos: 0.94, other: 4 },
      { slug: 'agent-insight/agent-a/team-photo', scope: 'org', cos: 0.93, other: 5 },
    ];
    for (const s of imgSeeds) {
      await imgEngine.putPage(s.slug, {
        type: 'image',
        page_kind: 'image',
        title: s.slug,
        compiled_truth: '',
        timeline: '',
        frontmatter: { memory_scope: s.scope },
      });
      await imgEngine.upsertChunks(s.slug, [
        {
          chunk_index: 0,
          chunk_text: s.slug,
          chunk_source: 'image_asset',
          embedding_image: imgVec(s.cos, s.other),
          modality: 'image',
        },
      ] satisfies ChunkInput[]);
    }
  });
  afterAll(async () => {
    await imgEngine.disconnect();
  }, 30_000);

  test('image-vector honors the viewer scope filter', async () => {
    const q = imgVec(1.0, 1);
    const all = (await imgEngine.searchVector(q, { limit: 50, embeddingColumn: 'embedding_image' }))
      .map(r => r.slug).sort();
    expect(all).toEqual([
      'agent-insight/agent-a/photo',
      'agent-insight/agent-a/team-photo',
      'agent-insight/agent-b/photo',
    ]);

    const forA = new Set(
      (await imgEngine.searchVector(q, { limit: 50, embeddingColumn: 'embedding_image', viewerAgentId: 'agent-a' }))
        .map(r => r.slug),
    );
    expect(forA.has('agent-insight/agent-a/photo')).toBe(true);
    expect(forA.has('agent-insight/agent-a/team-photo')).toBe(true); // org shared
    expect(forA.has('agent-insight/agent-b/photo')).toBe(false); // B owner-only
  });
});
