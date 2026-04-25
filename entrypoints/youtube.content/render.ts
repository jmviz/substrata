import { state } from '../../utils/state';
import { log } from '../../utils/log';
import { STORAGE_PREFIX, resolveTranscriptionLang } from '../../utils/constants';
import { applyRuby } from '../../utils/ruby';
import { fetchSubtitles } from './api';
import type { Cue, CaptionTrack, Word } from '../../utils/types';

function buildWordHighlightHtml(words: Word[], timeMs: number, langIso: string | null): string {
    const parts: string[] = [];
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const active = timeMs >= w.startMs && timeMs < w.endMs;
        const wordHtml = applyRuby(w.text, langIso);
        // Use the prefix from segment punctuation annotation if available;
        // fall back to a space separator for non-annotated words.
        const sep = i === 0 ? '' : (w.prefix != null ? w.prefix : ' ');
        if (sep) parts.push(sep);
        parts.push(`<span class="substrata-word${active ? ' substrata-word-active' : ''}">${wordHtml}</span>`);
    }
    return parts.join('');
}

export function getTracks(): Promise<CaptionTrack[]> {
    return new Promise((resolve) => {
        const handler = (e: CustomEvent) => {
            document.removeEventListener('SUBSTRATA_TRACKS_DATA', handler as EventListener);
            let tracks: CaptionTrack[] = [];
            try { tracks = JSON.parse(e.detail) || []; } catch (_) {}
            log(`Received ${tracks.length} tracks from bridge`);
            resolve(tracks);
        };
        document.addEventListener('SUBSTRATA_TRACKS_DATA', handler as EventListener);
        document.dispatchEvent(new CustomEvent('SUBSTRATA_GET_TRACKS'));
    });
}

interface SubtitleLangInfo {
    iso: string | null;
    bcp47: string | null;
}

function getSubtitleLang(storageKey: string): SubtitleLangInfo | null {
    const val = localStorage.getItem(STORAGE_PREFIX + storageKey);
    if (!val || val === 'none') return null;
    const entry = resolveTranscriptionLang(val.replace(/^translation:/, ''));
    if (!entry) return null;
    return { iso: entry.iso ? entry.iso.code : null, bcp47: entry.bcp47 || entry.iso.code };
}

export function applyOverlaySettings(): void {
    const el = document.getElementById('substrata-overlay');
    if (!el) return;
    el.style.setProperty('--substrata-bg-opacity', String(state.subtitleBgOpacity / 100));
    el.style.bottom = `${state.overlayOffsetBottom}px`;
}

export function renderOverlay(transcriptionCue: Cue | undefined, translationCue: Cue | undefined, timeMs: number): void {
    const el = document.getElementById('substrata-overlay');
    if (!el) return;

    const transcriptionText = (state.showTranscription && transcriptionCue) ? transcriptionCue.text : '';
    const translationText = (state.showTranslation && translationCue) ? translationCue.text : '';

    let html = '';
    if (transcriptionText || translationText) {
        const transcriptionLang = transcriptionText ? getSubtitleLang('transcription_lang') : null;
        const translationLang = translationText ? getSubtitleLang('translation_lang') : null;

        let transcriptionHtml = '';
        if (transcriptionText) {
            if (state.highlightCurrentWord && transcriptionCue!.words && transcriptionCue!.words.length > 0) {
                transcriptionHtml = buildWordHighlightHtml(transcriptionCue!.words!, timeMs, transcriptionLang ? transcriptionLang.iso : null);
            } else {
                transcriptionHtml = applyRuby(transcriptionText, transcriptionLang ? transcriptionLang.iso : null);
            }
        }
        const translationHtml = translationText ? applyRuby(translationText, translationLang ? translationLang.iso : null) : '';

        const transcriptionLangAttr = transcriptionLang && transcriptionLang.bcp47 ? ` lang="${transcriptionLang.bcp47}"` : '';
        const translationLangAttr = translationLang && translationLang.bcp47 ? ` lang="${translationLang.bcp47}"` : '';

        html = '<div class="substrata-line-container">';
        if (transcriptionHtml) html += `<span class="substrata-primary"${transcriptionLangAttr}>${transcriptionHtml}</span><br>`;
        if (translationHtml) html += `<span class="substrata-secondary"${translationLangAttr}>${translationHtml}</span>`;
        html += '</div>';
    }

    if (el.innerHTML !== html) el.innerHTML = html;
}

export function startRenderLoop(): void {
    if (state.activeInterval) clearInterval(state.activeInterval);
    const video = document.querySelector('video');
    if (!video) return;

    state.activeInterval = setInterval(() => {
        if (video.paused) return;
        const timeMs = video.currentTime * 1000;

        const transcriptionCue = state.transcriptionCues.find((c) => timeMs >= c.startMs && timeMs <= c.endMs);
        const translationCue = state.translationCues.find((c) => timeMs >= c.startMs && timeMs <= c.endMs);

        renderOverlay(transcriptionCue, translationCue, timeMs);
    }, 100);
}

export async function loadSubtitles(transcriptionCode: string | null, translationCode: string | null, injectedTranslationCues?: Cue[]): Promise<void> {
    log(`Loading subs: transcription_lang=${transcriptionCode}, translation_lang=${translationCode || 'none'}${injectedTranslationCues ? `, injected=${injectedTranslationCues.length} cues` : ''}`);
    const tracks = await getTracks();
    if (!tracks) return;

    if (transcriptionCode && transcriptionCode.startsWith('transcription:') && state.generatedTracks[transcriptionCode]) {
        state.transcriptionCues = state.generatedTracks[transcriptionCode];
        log(`Loaded cached AI transcription: ${transcriptionCode}`, state.transcriptionCues);
    } else {
        let transcriptionTrack: CaptionTrack | null = null;
        const effectiveTranscriptionCode = transcriptionCode && transcriptionCode.startsWith('transcription:') ? null : transcriptionCode;
        if (tracks && effectiveTranscriptionCode) {
            transcriptionTrack = tracks.find((t) => t.languageCode === effectiveTranscriptionCode) || null;
        }
        if (!transcriptionTrack && tracks.length > 0) {
            transcriptionTrack = tracks[0];
            log(`Auto-selected track: ${transcriptionTrack.languageCode}`);
        }

        if (transcriptionTrack) {
            state.transcriptionCues = await fetchSubtitles(transcriptionTrack);
        } else {
            state.transcriptionCues = [];
        }
    }

    if (injectedTranslationCues) {
        state.translationCues = injectedTranslationCues;
        log('Using injected translation cues.');
    } else if (translationCode && translationCode.startsWith('translation:')) {
        const translationLangCode = translationCode.split(':')[1];
        if (state.generatedTracks[translationLangCode]) {
            state.translationCues = state.generatedTracks[translationLangCode];
            log(`Loaded cached AI translation: ${translationLangCode}`, state.translationCues);
        } else {
            state.translationCues = [];
        }
    } else if (translationCode) {
        const translationTrack = tracks.find((t) => t.languageCode === translationCode);
        if (translationTrack) {
            state.translationCues = await fetchSubtitles(translationTrack);
        } else {
            state.translationCues = [];
        }
    } else {
        state.translationCues = [];
    }

    startRenderLoop();
}
