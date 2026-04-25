import { describe, it, expect, beforeEach } from 'vitest';
import { state } from '../../../utils/state';
import { STORAGE_PREFIX } from '../../../utils/constants';
import type { Cue } from '../../../utils/types';

// Tests for the persistent cache logic (saveToPersistentCache + restoreGeneratedTracksFromCache)
// extracted from api.js. These are critical during TS migration since they involve
// localStorage serialization round-trips and string key manipulation.

function saveToPersistentCache(key: string, data: unknown): void {
    try {
        localStorage.setItem(key, JSON.stringify(data));

        const cacheKeys: string[] = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}cache_keys`) || '[]');
        const idx = cacheKeys.indexOf(key);
        if (idx > -1) cacheKeys.splice(idx, 1);

        cacheKeys.push(key);

        while (cacheKeys.length > 20) {
            const oldKey = cacheKeys.shift()!;
            localStorage.removeItem(oldKey);
        }

        localStorage.setItem(`${STORAGE_PREFIX}cache_keys`, JSON.stringify(cacheKeys));
    } catch (e) {
        console.warn('[substrata] Cache save failed (quota?):', e);
    }
}

function restoreGeneratedTracks(vid: string): Record<string, Cue[]> {
    const restored: Record<string, Cue[]> = {};
    const cacheKeys: string[] = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}cache_keys`) || '[]');
    const prefix = `${STORAGE_PREFIX}cache_${vid}_`;

    cacheKeys.forEach((key) => {
        if (!key.startsWith(prefix)) return;
        const suffix = key.substring(prefix.length);
        if (!suffix.startsWith('translation:') && !suffix.startsWith('transcription:')) return;

        try {
            const data = localStorage.getItem(key);
            if (data) {
                const cues: Cue[] = JSON.parse(data);
                if (suffix.startsWith('translation:')) {
                    const langCode = suffix.substring(12);
                    restored[langCode] = cues;
                } else {
                    restored[suffix] = cues;
                }
            }
        } catch(e) {}
    });
    return restored;
}

describe('persistent cache: saveToPersistentCache', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('should store data and update cache keys', () => {
        const key = `${STORAGE_PREFIX}cache_abc_en`;
        const data: Cue[] = [{ startMs: 0, endMs: 1000, text: 'Hello' }];
        saveToPersistentCache(key, data);

        const stored = JSON.parse(localStorage.getItem(key)!);
        expect(stored).toEqual(data);

        const keys = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}cache_keys`)!);
        expect(keys).toContain(key);
    });

    it('should move a key to the end when re-saved (LRU)', () => {
        saveToPersistentCache(`${STORAGE_PREFIX}cache_a`, []);
        saveToPersistentCache(`${STORAGE_PREFIX}cache_b`, []);
        saveToPersistentCache(`${STORAGE_PREFIX}cache_a`, []); // re-save a

        const keys = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}cache_keys`)!);
        expect(keys[keys.length - 1]).toBe(`${STORAGE_PREFIX}cache_a`);
        // No duplicates
        expect(keys.filter((k: string) => k === `${STORAGE_PREFIX}cache_a`).length).toBe(1);
    });

    it('should evict oldest entries when exceeding 20', () => {
        for (let i = 0; i < 25; i++) {
            saveToPersistentCache(`${STORAGE_PREFIX}cache_${i}`, [{ text: `line ${i}` }]);
        }

        const keys = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}cache_keys`)!);
        expect(keys).toHaveLength(20);

        // First 5 should have been evicted
        for (let j = 0; j < 5; j++) {
            expect(localStorage.getItem(`${STORAGE_PREFIX}cache_${j}`)).toBeNull();
        }

        // Remaining should still exist
        for (let k = 5; k < 25; k++) {
            expect(localStorage.getItem(`${STORAGE_PREFIX}cache_${k}`)).not.toBeNull();
        }
    });

    it('should serialize cues with word-level timing', () => {
        const cues: Cue[] = [{
            startMs: 0,
            endMs: 2000,
            text: 'Hello world',
            words: [
                { text: 'Hello', startMs: 0, endMs: 800 },
                { text: 'world', startMs: 900, endMs: 2000 }
            ]
        }];

        const key = `${STORAGE_PREFIX}cache_vid_en`;
        saveToPersistentCache(key, cues);

        const restored = JSON.parse(localStorage.getItem(key)!);
        expect(restored[0].words).toHaveLength(2);
        expect(restored[0].words[0].text).toBe('Hello');
        expect(restored[0].words[1].startMs).toBe(900);
    });
});

describe('persistent cache: restoreGeneratedTracks', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('should restore translation tracks keyed by language code', () => {
        const cues: Cue[] = [{ startMs: 0, endMs: 1000, text: 'Hola' }];
        const key = `${STORAGE_PREFIX}cache_vid1_translation:es`;
        saveToPersistentCache(key, cues);

        const result = restoreGeneratedTracks('vid1');
        expect(result['es']).toEqual(cues);
    });

    it('should restore transcription tracks keyed by full prefix', () => {
        const cues: Cue[] = [{ startMs: 0, endMs: 1000, text: 'Hello' }];
        const key = `${STORAGE_PREFIX}cache_vid1_transcription:en`;
        saveToPersistentCache(key, cues);

        const result = restoreGeneratedTracks('vid1');
        expect(result['transcription:en']).toEqual(cues);
    });

    it('should not restore regular YouTube subtitle caches', () => {
        const key = `${STORAGE_PREFIX}cache_vid1_en`;
        saveToPersistentCache(key, [{ text: 'test' }]);

        const result = restoreGeneratedTracks('vid1');
        expect(Object.keys(result)).toHaveLength(0);
    });

    it('should not restore tracks for a different video', () => {
        const key = `${STORAGE_PREFIX}cache_vid1_translation:es`;
        saveToPersistentCache(key, [{ text: 'Hola' }]);

        const result = restoreGeneratedTracks('vid2');
        expect(Object.keys(result)).toHaveLength(0);
    });

    it('should restore multiple tracks for the same video', () => {
        saveToPersistentCache(`${STORAGE_PREFIX}cache_v_translation:es`, [{ text: 'Hola' }]);
        saveToPersistentCache(`${STORAGE_PREFIX}cache_v_translation:fr`, [{ text: 'Bonjour' }]);
        saveToPersistentCache(`${STORAGE_PREFIX}cache_v_transcription:en`, [{ text: 'Hello' }]);

        const result = restoreGeneratedTracks('v');
        expect(Object.keys(result)).toHaveLength(3);
        expect(result['es'][0].text).toBe('Hola');
        expect(result['fr'][0].text).toBe('Bonjour');
        expect(result['transcription:en'][0].text).toBe('Hello');
    });

    it('should return empty object when no cached tracks exist', () => {
        const result = restoreGeneratedTracks('nonexistent');
        expect(Object.keys(result)).toHaveLength(0);
    });
});
