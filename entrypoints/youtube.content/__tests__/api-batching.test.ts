import { describe, it, expect, beforeEach } from 'vitest';
import { STORAGE_PREFIX, DEFAULT_TRANSLATION_BATCH_SIZE } from '../../../utils/constants';
import type { Cue, TranslationBatch } from '../../../utils/types';

// Extract and test the batch-splitting logic from translateSubtitles in api.js.
// This is pure computation that's critical to get right during refactoring.

function buildBatches(allCues: Cue[], batchSize: number, batchOverlap: number): TranslationBatch[] {
    const stride = batchSize - batchOverlap;
    const batches: TranslationBatch[] = [];
    for (let batchStart = 0; batchStart < allCues.length; batchStart += stride) {
        const batchCues = allCues.slice(batchStart, batchStart + batchSize);
        const overlapCount = (batches.length === 0) ? 0 : Math.min(batchOverlap, batchCues.length);
        batches.push({ cues: batchCues, overlapCount: overlapCount });
    }
    return batches;
}

function makeCues(n: number): Cue[] {
    const cues: Cue[] = [];
    for (let i = 0; i < n; i++) {
        cues.push({ startMs: i * 1000, endMs: (i + 1) * 1000, text: `Line ${i}` });
    }
    return cues;
}

describe('translation batch splitting', () => {
    const BATCH_OVERLAP = 5;

    it('should create a single batch for small cue arrays', () => {
        const cues = makeCues(10);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);

        expect(batches).toHaveLength(1);
        expect(batches[0].cues).toHaveLength(10);
        expect(batches[0].overlapCount).toBe(0);
    });

    it('should split into multiple batches when cues exceed batch size', () => {
        const cues = makeCues(3000);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);

        expect(batches.length).toBeGreaterThan(1);
        // First batch has no overlap
        expect(batches[0].overlapCount).toBe(0);
        expect(batches[0].cues).toHaveLength(1500);
        // Second batch has overlap
        expect(batches[1].overlapCount).toBe(BATCH_OVERLAP);
    });

    it('should not lose any cues after trimming overlap', () => {
        const cues = makeCues(3200);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);

        let totalLines = 0;
        for (let i = 0; i < batches.length; i++) {
            totalLines += batches[i].cues.length - batches[i].overlapCount;
        }
        expect(totalLines).toBe(cues.length);
    });

    it('should handle edge case: exactly one batch size creates a tiny second batch', () => {
        // stride = 1500 - 5 = 1495, so after first batch, 5 cues remain → second batch
        const cues = makeCues(1500);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);

        expect(batches).toHaveLength(2);
        expect(batches[0].overlapCount).toBe(0);
        expect(batches[1].overlapCount).toBe(BATCH_OVERLAP);
        // Total after trimming should equal input
        const total = batches[0].cues.length + batches[1].cues.length - batches[1].overlapCount;
        expect(total).toBe(1500);
    });

    it('should handle edge case: one more than batch size', () => {
        const cues = makeCues(1501);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);

        expect(batches).toHaveLength(2);
        // Second batch should have 6 cues (5 overlap + 1 new)
        expect(batches[1].cues).toHaveLength(6);
        expect(batches[1].overlapCount).toBe(BATCH_OVERLAP);
    });

    it('should handle edge case: cue count smaller than overlap', () => {
        const cues = makeCues(3);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);

        expect(batches).toHaveLength(1);
        expect(batches[0].cues).toHaveLength(3);
    });

    it('should handle edge case: empty cue array', () => {
        const batches = buildBatches([], 1500, BATCH_OVERLAP);
        expect(batches).toHaveLength(0);
    });

    it('should produce correct stride between batches', () => {
        const cues = makeCues(5000);
        const batches = buildBatches(cues, 1500, BATCH_OVERLAP);
        const stride = 1500 - BATCH_OVERLAP; // 1495

        // Second batch should start at stride offset
        expect(batches[1].cues[0]).toEqual(cues[stride]);
    });
});

describe('MAX_PARALLEL clamping logic', () => {
    function clampMaxParallel(value: string | null | undefined, defaultVal: number): number {
        let MAX_PARALLEL = parseInt(value as string) || defaultVal;
        if (!isFinite(MAX_PARALLEL) || MAX_PARALLEL < 1) MAX_PARALLEL = defaultVal;
        if (MAX_PARALLEL > 16) MAX_PARALLEL = 16;
        return MAX_PARALLEL;
    }

    it('should use default for null/undefined', () => {
        expect(clampMaxParallel(null, 4)).toBe(4);
        expect(clampMaxParallel(undefined, 4)).toBe(4);
    });

    it('should parse valid numbers', () => {
        expect(clampMaxParallel('8', 4)).toBe(8);
        expect(clampMaxParallel('1', 4)).toBe(1);
    });

    it('should cap at 16', () => {
        expect(clampMaxParallel('100', 4)).toBe(16);
    });

    it('should use default for non-numeric strings', () => {
        expect(clampMaxParallel('abc', 4)).toBe(4);
    });

    it('should use default for 0', () => {
        expect(clampMaxParallel('0', 4)).toBe(4);
    });

    it('should use default for negative values', () => {
        expect(clampMaxParallel('-5', 4)).toBe(4);
    });
});
