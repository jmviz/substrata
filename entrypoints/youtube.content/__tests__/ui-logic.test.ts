import { describe, it, expect, beforeEach } from 'vitest';
import { state } from '../../../utils/state';
import { STORAGE_PREFIX, LANGUAGES, langByBcp47 } from '../../../utils/constants';
import type { CaptionTrack } from '../../../utils/types';

// Test getTrackDisplayName logic (extracted from ui.js)
function getTrackDisplayName(t: CaptionTrack): string {
    const entry = langByBcp47(t.languageCode);
    if (entry) return entry.name;
    if (t.name && t.name.simpleText) return t.name.simpleText;
    if (t.languageName && t.languageName.simpleText) return t.languageName.simpleText;
    return t.languageCode;
}

// Test track deduplication logic (extracted from populateDropdowns)
function deduplicateTracks(tracks: CaptionTrack[]): CaptionTrack[] {
    const dedupTracks: CaptionTrack[] = [];
    const seenCodes: Record<string, boolean> = {};
    const seenNames: Record<string, boolean> = {};
    const sorted = tracks.slice().sort((a, b) => {
        if (a.kind === 'asr' && b.kind !== 'asr') return 1;
        if (a.kind !== 'asr' && b.kind === 'asr') return -1;
        return 0;
    });
    sorted.forEach((t) => {
        const code = t.languageCode;
        const name = getTrackDisplayName(t);
        if (!seenCodes[code] && !seenNames[name]) {
            dedupTracks.push(t);
            seenCodes[code] = true;
            seenNames[name] = true;
        }
    });
    return dedupTracks;
}

describe('getTrackDisplayName', () => {
    it('should use LANGUAGES name for known bcp47 codes', () => {
        expect(getTrackDisplayName({ languageCode: 'en' })).toBe('English (US)');
        expect(getTrackDisplayName({ languageCode: 'ja' })).toBe('Japanese');
        expect(getTrackDisplayName({ languageCode: 'zh-CN' })).toBe('Chinese (Simplified)');
    });

    it('should fall back to track name.simpleText', () => {
        expect(getTrackDisplayName({
            languageCode: 'unknown-code',
            name: { simpleText: 'Custom Track' }
        })).toBe('Custom Track');
    });

    it('should fall back to languageName.simpleText', () => {
        expect(getTrackDisplayName({
            languageCode: 'unknown-code',
            languageName: { simpleText: 'Custom Language' }
        })).toBe('Custom Language');
    });

    it('should fall back to raw languageCode', () => {
        expect(getTrackDisplayName({ languageCode: 'xx-YY' })).toBe('xx-YY');
    });
});

describe('track deduplication', () => {
    it('should prefer non-ASR tracks over ASR tracks', () => {
        const tracks: CaptionTrack[] = [
            { languageCode: 'en', kind: 'asr', name: { simpleText: 'English (auto)' } },
            { languageCode: 'en', kind: 'standard', name: { simpleText: 'English' } },
        ];
        const result = deduplicateTracks(tracks);
        expect(result).toHaveLength(1);
        expect(result[0].kind).toBe('standard');
    });

    it('should deduplicate by language code', () => {
        const tracks: CaptionTrack[] = [
            { languageCode: 'en', kind: 'standard' },
            { languageCode: 'en', kind: 'standard' },
            { languageCode: 'fr', kind: 'standard' },
        ];
        const result = deduplicateTracks(tracks);
        expect(result).toHaveLength(2);
    });

    it('should deduplicate by display name', () => {
        // Two tracks with different codes but same display name
        const tracks: CaptionTrack[] = [
            { languageCode: 'en', kind: 'standard' },
            { languageCode: 'en-US', kind: 'standard', name: { simpleText: 'English (US)' } },
        ];
        const result = deduplicateTracks(tracks);
        expect(result).toHaveLength(1);
    });

    it('should keep all tracks with different languages', () => {
        const tracks: CaptionTrack[] = [
            { languageCode: 'en', kind: 'standard' },
            { languageCode: 'fr', kind: 'standard' },
            { languageCode: 'de', kind: 'standard' },
        ];
        const result = deduplicateTracks(tracks);
        expect(result).toHaveLength(3);
    });

    it('should return empty array for empty input', () => {
        expect(deduplicateTracks([])).toEqual([]);
    });
});

describe('settings toggle parsing', () => {
    // This mirrors the pattern used in createUI for parsing boolean localStorage values
    function parseBoolSetting(value: string | null, defaultVal: boolean): boolean {
        if (value === null) return defaultVal;
        return value !== '0';
    }

    it('should return default when value is null', () => {
        expect(parseBoolSetting(null, true)).toBe(true);
        expect(parseBoolSetting(null, false)).toBe(false);
    });

    it('should return false for "0"', () => {
        expect(parseBoolSetting('0', true)).toBe(false);
    });

    it('should return true for "1"', () => {
        expect(parseBoolSetting('1', false)).toBe(true);
    });

    it('should return true for any non-"0" string', () => {
        expect(parseBoolSetting('yes', false)).toBe(true);
        expect(parseBoolSetting('true', false)).toBe(true);
    });
});
