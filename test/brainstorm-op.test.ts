/**
 * `brainstorm` exposed as an MCP tool (was CLI-only).
 *
 * Pins:
 *   - Registered as an MCP operation (read scope, MCP-only: no cliHints → doesn't clobber the
 *     existing CLI_ONLY `brainstorm` command; importing cli.ts must not throw the collision check).
 *   - `compactBrainstorm` returns only judge-passed ideas + citations + score/note + cost (keeps a
 *     ~72-idea run from flooding the caller); raw close/far sets are dropped.
 *   - Handler fast-fails with a clean `chat_unavailable` OperationError when no chat provider is
 *     configured — instead of burning ~2 min failing every cross.
 */
import { describe, test, expect } from 'bun:test';
import { operations, compactBrainstorm } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/operations.ts';
import type { BrainstormResult } from '../src/core/brainstorm/orchestrator.ts';
// Importing cli.ts runs the module-load CLI-collision check — it throws if `brainstorm` (op name)
// collided with a CLI command name. This import passing is itself the "no CLI regression" guard.
import '../src/cli.ts';

const op = operations.find((o) => o.name === 'brainstorm')!;

describe('brainstorm MCP op', () => {
  test('registered as an MCP tool: read scope, MCP-only (no cliHints), expected params', () => {
    expect(op).toBeDefined();
    expect(op.scope).toBe('read');
    expect(op.mutating).toBe(false);
    expect(op.localOnly).toBeUndefined(); // exposed on the HTTP MCP surface
    expect(op.cliHints).toBeUndefined(); // MCP-only; the CLI_ONLY `brainstorm` stays authoritative
    expect(op.params.question?.required).toBe(true);
    expect(op.params.mode?.enum).toEqual(['brainstorm', 'lsd']);
    expect(op.params.max_cost_usd?.type).toBe('number');
    expect(op.params.max_far_set?.type).toBe('number');
    expect(op.params.verbose?.type).toBe('boolean');
  });

  test('compactBrainstorm: only passed ideas, with citations + judge score/note + cost', () => {
    const result = {
      profile_label: 'brainstorm',
      question: 'q',
      embedding_model: 'm',
      ideas: [
        {
          id: '01',
          text: 'kept',
          close_slug: 'a',
          far_slug: 'b',
          distance_score: 0.4,
          passes: true,
          judge: { id: '01', scores: {}, weighted_score: 4.2, passes: true, note: 'strong' },
        },
        { id: '02', text: 'dropped', close_slug: 'c', far_slug: 'd', distance_score: 0.3, passes: false },
      ],
      close_set: [{ slug: 'a', title: 'A' }],
      far_set: [{ slug: 'b', title: 'B', distance_score: 0.4, source: 'corpus-sample' }],
      active_bias_tags: null,
      short_of_target: false,
      judge_failed: false,
      cost: { estimated_usd: 0.1, actual_usd: 0.12, input_tokens: 100, output_tokens: 200 },
    } as unknown as BrainstormResult;

    const c = compactBrainstorm(result) as {
      idea_count: number;
      total_generated: number;
      ideas: Array<Record<string, unknown>>;
      cost: { actual_usd: number };
      close_set?: unknown;
      far_set?: unknown;
    };
    expect(c.idea_count).toBe(1);
    expect(c.total_generated).toBe(2);
    expect(c.ideas).toHaveLength(1);
    expect(c.ideas[0]).toEqual({
      text: 'kept',
      close_slug: 'a',
      far_slug: 'b',
      distance_score: 0.4,
      judge_score: 4.2,
      judge_note: 'strong',
    });
    expect(c.cost.actual_usd).toBe(0.12);
    // the raw close/far sets are NOT dumped into the compact response
    expect(c.close_set).toBeUndefined();
    expect(c.far_set).toBeUndefined();
  });

  test('handler fast-fails with chat_unavailable when no chat provider is configured', async () => {
    // No configureGateway() in this process → isAvailable('chat') is false → the pre-check throws
    // before the engine is even touched, so a bare ctx is enough.
    const ctx = { engine: {}, remote: true } as unknown as OperationContext;
    let err: unknown;
    try {
      await op.handler(ctx, { question: 'ideas about faster CI' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect((err as { name?: string }).name).toBe('OperationError');
    expect((err as { code?: string }).code).toBe('chat_unavailable');
  });
});
