import type { AppState } from './types';

export const state: AppState = {
    activeInterval: null,
    initInterval: null,
    transcriptionCues: [],
    translationCues: [],
    availableTracks: [],
    generatedTracks: {},
    subtitleCache: {},
    isPanelOpen: false,
    currentTranslationLanguage: null,
    currentTranscriptionLanguage: null,
    showTranscription: true,
    showTranslation: true,
    highlightCurrentWord: true,
    isTranscribing: false,
    translationInFlight: null,
    overlayOffsetBottom: 60,
    subtitleBgOpacity: 75,
    _cleanupUI: null,
};
