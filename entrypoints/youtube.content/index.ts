import './style.css';
import { state } from '../../utils/state';
import { log } from '../../utils/log';
import { STORAGE_PREFIX } from '../../utils/constants';
import { fetchSubtitles, restoreGeneratedTracksFromCache } from './api';
import { createUI, populateDropdowns } from './ui';
import { getTracks, loadSubtitles, startRenderLoop } from './render';
import type { CaptionTrack } from '../../utils/types';

export default defineContentScript({
    matches: ['https://www.youtube.com/*'],
    runAt: 'document_idle',

    main() {
        console.log('[substrata] Content script loaded (Isolated World).');

        function init(): void {
            if (state.initInterval) clearInterval(state.initInterval);

            let uiCreated = false;
            let trackAttempts = 0;
            const maxTrackAttempts = 3;

            state.initInterval = setInterval(async () => {
                const controlsReady = document.querySelector('.ytp-right-controls');

                if (!uiCreated && controlsReady) {
                    uiCreated = true;
                    await createUI();
                }

                if (trackAttempts < maxTrackAttempts) {
                    trackAttempts++;
                    const tracks = await getTracks();
                    const newTracks: CaptionTrack[] = tracks || [];
                    if (newTracks.length > state.availableTracks.length) {
                        const firstLoad = state.availableTracks.length === 0 && newTracks.length > 0;
                        state.availableTracks = newTracks;
                        restoreGeneratedTracksFromCache();

                        if (firstLoad && state.transcriptionCues.length === 0) {
                            const s = localStorage.getItem(STORAGE_PREFIX + 'transcription_lang');
                            const t = localStorage.getItem(STORAGE_PREFIX + 'translation_lang');

                            let autoTranscriptionCode: string;
                            if (s && s.startsWith('transcription:') && state.generatedTracks[s]) {
                                autoTranscriptionCode = s;
                            } else if (s && !s.startsWith('transcription:')) {
                                const trackExists = newTracks.some((tr) => tr.languageCode === s);
                                autoTranscriptionCode = trackExists ? s : newTracks[0].languageCode;
                            } else {
                                autoTranscriptionCode = newTracks[0].languageCode;
                            }

                            let autoTranslationCode: string | null;
                            if (t && t.startsWith('translation:') && state.generatedTracks[t.split(':')[1]]) {
                                autoTranslationCode = t;
                            } else if (t && t !== 'none' && !t.startsWith('translation:')) {
                                const translationTrackExists = newTracks.some((tr) => tr.languageCode === t);
                                autoTranslationCode = translationTrackExists ? t : null;
                            } else {
                                autoTranslationCode = null;
                            }

                            localStorage.setItem(STORAGE_PREFIX + 'transcription_lang', autoTranscriptionCode);
                            localStorage.setItem(STORAGE_PREFIX + 'translation_lang', autoTranslationCode || 'none');
                            if (uiCreated) populateDropdowns();
                            loadSubtitles(autoTranscriptionCode, autoTranslationCode);
                        } else {
                            if (uiCreated) populateDropdowns();
                        }
                    }
                    if (newTracks.length > 0 || trackAttempts >= maxTrackAttempts) {
                        clearInterval(state.initInterval!);
                        state.initInterval = null;
                    }
                } else {
                    clearInterval(state.initInterval!);
                    state.initInterval = null;
                }
            }, 1500);
        }

        document.addEventListener('yt-navigate-finish', () => {
            log('Navigation detected, resetting state');
            state.availableTracks = [];
            state.transcriptionCues = [];
            state.translationCues = [];
            state.generatedTracks = {};
            state.subtitleCache = {};
            state.currentTranslationLanguage = null;
            state.currentTranscriptionLanguage = null;
            state.isTranscribing = false;
            state.isPanelOpen = false;
            if (state._cleanupUI) state._cleanupUI();
            if (state.activeInterval) clearInterval(state.activeInterval);
            if (state.initInterval) clearInterval(state.initInterval);

            const elOverlay = document.getElementById('substrata-overlay');
            if (elOverlay) elOverlay.remove();

            const elBtn = document.getElementById('substrata-btn');
            if (elBtn) elBtn.remove();

            const elPanel = document.getElementById('substrata-panel');
            if (elPanel) elPanel.remove();

            setTimeout(init, 1500);
        });

        init();
    },
});
