/**
 * Databricks AI Gateway model aliases (system.ai.claude-… / databricks-claude-…) must price like
 * their canonical vendor id — otherwise cost-aware paths (brainstorm, dream budget-meter,
 * takes-quality) hit "no pricing entry". Fix: stripGatewayModelAlias, applied in every pricing lookup.
 */
import { describe, expect, test } from 'bun:test';
import { stripGatewayModelAlias } from '../src/core/model-id.ts';
import { canonicalLookup } from '../src/core/model-pricing.ts';
import { estimateMaxCostUsd } from '../src/core/anthropic-pricing.ts';
import { getPricing } from '../src/core/takes-quality-eval/pricing.ts';

describe('gateway model-alias pricing', () => {
  test('stripGatewayModelAlias maps gateway ids → canonical vendor ids (only)', () => {
    expect(stripGatewayModelAlias('anthropic:system.ai.claude-opus-4-8')).toBe(
      'anthropic:claude-opus-4-8',
    );
    expect(stripGatewayModelAlias('anthropic:databricks-claude-haiku-4-5')).toBe(
      'anthropic:claude-haiku-4-5',
    );
    expect(stripGatewayModelAlias('system.ai.claude-opus-4-8')).toBe('claude-opus-4-8');
    // Canonical ids + non-alias models pass through untouched.
    expect(stripGatewayModelAlias('anthropic:claude-opus-4-8')).toBe('anthropic:claude-opus-4-8');
    expect(stripGatewayModelAlias('ollama:embeddinggemma')).toBe('ollama:embeddinggemma');
  });

  test('canonicalLookup prices the gateway Opus/Haiku ids like their canonical ids', () => {
    const opus = canonicalLookup('anthropic:claude-opus-4-8');
    expect(opus).toBeDefined();
    expect(canonicalLookup('anthropic:system.ai.claude-opus-4-8')).toEqual(opus!);
    expect(canonicalLookup('anthropic:system.ai.claude-haiku-4-5')).toEqual(
      canonicalLookup('anthropic:claude-haiku-4-5')!,
    );
  });

  test('estimateMaxCostUsd resolves the gateway Opus id (was null → brainstorm hard-fail)', () => {
    const c = estimateMaxCostUsd('anthropic:system.ai.claude-opus-4-8', 1_000_000, 1_000_000);
    expect(c).not.toBeNull();
    expect(c!).toBeGreaterThan(0);
  });

  test('getPricing (takes-quality allowlist) resolves the gateway Opus id', () => {
    expect(getPricing('anthropic:system.ai.claude-opus-4-8').input_per_1m).toBeGreaterThan(0);
  });
});
