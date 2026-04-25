import type { CaptionTrack, Language } from '../../utils/types';
import { state } from '../../utils/state';
import {
    STORAGE_PREFIX, LANGUAGES, DEFAULT_TRANSLATION_URL, DEFAULT_TRANSLATION_MODEL,
    DEFAULT_TRANSLATION_BATCH_SIZE, DEFAULT_TRANSLATION_MAX_PARALLEL,
    DEFAULT_TRANSCRIPTION_URL, DEFAULT_TRANSCRIPTION_MODEL, DEFAULT_TRANSCRIPTION_MAX_PARALLEL,
    DEFAULT_TRANSCRIPTION_MB_PER_REQ, DEFAULT_SUBTITLE_BG_OPACITY,
    langByBcp47, langByIso, resolveTranscriptionLang
} from '../../utils/constants';
import { translateSubtitles, fetchSubtitles, startTranscription } from './api';
import { startRenderLoop, getTracks, applyOverlaySettings } from './render';

const getTrackDisplayName = (t: CaptionTrack): string => {
    const entry = langByBcp47(t.languageCode) || langByIso(t.languageCode);
    if (entry) return entry.name;
    if (t.name && t.name.simpleText) return t.name.simpleText;
    if (t.languageName && t.languageName.simpleText) return t.languageName.simpleText;
    return t.languageCode;
};

export const populateDropdowns = (): void => {
    const transcriptionLangSelect = document.getElementById('substrata-transcription-lang') as HTMLSelectElement | null;
    const translationLangSelect = document.getElementById('substrata-translation-lang') as HTMLSelectElement | null;
    const savedTranscriptionLang = localStorage.getItem(`${STORAGE_PREFIX}transcription_lang`);
    const savedTranslationLang = localStorage.getItem(`${STORAGE_PREFIX}translation_lang`);

    if (!transcriptionLangSelect || !translationLangSelect) return;

    // Deduplicate tracks: prefer non-ASR over ASR for same language/display name
    const dedupTracks: CaptionTrack[] = [];
    const seenCodes: Record<string, boolean> = {};
    const seenNames: Record<string, boolean> = {};
    const sorted = state.availableTracks.slice().sort((a: CaptionTrack, b: CaptionTrack): number => {
        if (a.kind === 'asr' && b.kind !== 'asr') return 1;
        if (a.kind !== 'asr' && b.kind === 'asr') return -1;
        return 0;
    });
    sorted.forEach((t: CaptionTrack) => {
        const code = t.languageCode;
        const name = getTrackDisplayName(t);
        if (!seenCodes[code] && !seenNames[name]) {
            dedupTracks.push(t);
            seenCodes[code] = true;
            seenNames[name] = true;
        }
    });

    transcriptionLangSelect.innerHTML = '';
    if (dedupTracks.length > 0) {
        const grpYT = document.createElement('optgroup');
        grpYT.label = 'YouTube Subtitles';
        dedupTracks.forEach((t: CaptionTrack) => {
            const opt = document.createElement('option');
            opt.value = t.languageCode;
            let text = getTrackDisplayName(t);
            if (t.isDefault) text += ' (Default)';
            if (t.kind === 'asr') text += ' (Auto)';
            opt.text = text;
            grpYT.appendChild(opt);
        });
        transcriptionLangSelect.appendChild(grpYT);
    }

    const grpTranscribe = document.createElement('optgroup');
    grpTranscribe.label = 'AI Transcription';
    LANGUAGES.filter((l: Language) => l.iso.whisper).forEach((lang: Language) => {
        const key = lang.bcp47 || lang.iso.code;
        const opt = document.createElement('option');
        opt.value = `transcription:${key}`;
        if (state.generatedTracks[`transcription:${key}`]) {
            opt.text = `[✓] ${lang.name}`;
        } else if (state.currentTranscriptionLanguage === key) {
            opt.text = `[Transcribing...] ${lang.name}`;
            opt.disabled = true;
        } else {
            opt.text = lang.name;
        }
        grpTranscribe.appendChild(opt);
    });
    transcriptionLangSelect.appendChild(grpTranscribe);

    if (savedTranscriptionLang) transcriptionLangSelect.value = savedTranscriptionLang;

    const actualTranscriptionLang = transcriptionLangSelect.value;
    const transcriptionLangEntry = resolveTranscriptionLang(actualTranscriptionLang || null);
    const transcriptionLangBcp47 = transcriptionLangEntry ? transcriptionLangEntry.bcp47 : null;

    translationLangSelect.innerHTML = '';
    const optNone = document.createElement('option');
    optNone.value = 'none';
    optNone.text = 'None (Disable)';
    translationLangSelect.appendChild(optNone);

    if (dedupTracks.length > 0) {
        const grpAvail = document.createElement('optgroup');
        grpAvail.label = 'YouTube Subtitles';
        dedupTracks.forEach((t: CaptionTrack) => {
            const opt = document.createElement('option');
            opt.value = t.languageCode;
            opt.text = getTrackDisplayName(t);
            grpAvail.appendChild(opt);
        });
        translationLangSelect.appendChild(grpAvail);
    }

    const isTranscriptionSource = actualTranscriptionLang && actualTranscriptionLang.startsWith('transcription:');
    const grpGen = document.createElement('optgroup');
    grpGen.label = isTranscriptionSource ? 'AI Translation (transcription required)' : 'AI Translation';
    LANGUAGES.filter((l: Language) => l.bcp47).forEach((lang: Language) => {
        const opt = document.createElement('option');
        opt.value = `translation:${lang.bcp47}`;
        if (state.generatedTracks[lang.bcp47!]) {
            opt.text = `[✓] ${lang.name}`;
        } else if (state.currentTranslationLanguage === lang.bcp47) {
            opt.text = `[Translating...] ${lang.name}`;
            opt.disabled = true;
        } else {
            opt.text = lang.name;
        }
        if (transcriptionLangBcp47 && lang.bcp47 === transcriptionLangBcp47) {
            opt.disabled = true;
            opt.style.color = '#666';
        }
        grpGen.appendChild(opt);
    });
    translationLangSelect.appendChild(grpGen);

    if (savedTranslationLang) translationLangSelect.value = savedTranslationLang;

    const redoTranscription = document.getElementById('substrata-redo-transcription');
    const redoTranslation = document.getElementById('substrata-redo-translation');
    if (redoTranscription) {
        const vv = transcriptionLangSelect.value;
        redoTranscription.style.display = (vv && vv.startsWith('transcription:') && state.generatedTracks[vv]) ? 'inline' : 'none';
    }
    if (redoTranslation) {
        const sv = translationLangSelect.value;
        const translationKey = sv && sv.startsWith('translation:') ? sv.split(':')[1] : null;
        redoTranslation.style.display = translationKey ? 'inline' : 'none';
    }
};

export const togglePanel = (): void => {
    const panel = document.getElementById('substrata-panel');
    if (!panel) return;
    state.isPanelOpen = !state.isPanelOpen;
    if (state.isPanelOpen) {
        panel.classList.add('visible');
        populateDropdowns();
        document.getElementById('substrata-status')!.innerText = '';
    } else {
        panel.classList.remove('visible');
    }
};

export const createUI = async (): Promise<void> => {
    const controls = document.querySelector('.ytp-right-controls');
    if (!controls || document.getElementById('substrata-btn')) return;

    const btn = document.createElement('div');
    btn.id = 'substrata-btn';
    btn.className = 'substrata-btn';
    btn.innerText = 'S';
    btn.title = 'advanced multilingual subtitles for youtube';

    const settingsBtn = document.querySelector('.ytp-settings-button');
    if (settingsBtn && settingsBtn.parentNode) {
        settingsBtn.parentNode.insertBefore(btn, settingsBtn);
    } else {
        controls.appendChild(btn);
    }

    const player = document.querySelector('#movie_player');
    if (!player) return;

    const panel = document.createElement('div');
    panel.id = 'substrata-panel';

    const savedTranslationUrl = localStorage.getItem(`${STORAGE_PREFIX}translation_url`) || DEFAULT_TRANSLATION_URL;
    const savedTranslationModel = localStorage.getItem(`${STORAGE_PREFIX}translation_model`) || DEFAULT_TRANSLATION_MODEL;
    const savedTranslationMaxParallel = localStorage.getItem(`${STORAGE_PREFIX}translation_max_parallel`) || DEFAULT_TRANSLATION_MAX_PARALLEL;

    const savedTranscriptionUrl = localStorage.getItem(`${STORAGE_PREFIX}transcription_url`) || DEFAULT_TRANSCRIPTION_URL;
    const savedTranscriptionModel = localStorage.getItem(`${STORAGE_PREFIX}transcription_model`) || DEFAULT_TRANSCRIPTION_MODEL;
    const savedTranscriptionMaxParallel = localStorage.getItem(`${STORAGE_PREFIX}transcription_max_parallel`) || DEFAULT_TRANSCRIPTION_MAX_PARALLEL;
    const savedTranscriptionMbPerReq = localStorage.getItem(`${STORAGE_PREFIX}transcription_mb_per_req`) || DEFAULT_TRANSCRIPTION_MB_PER_REQ;

    // Load API keys from secure extension storage
    let storedKeys: Record<string, string> = {};
    try {
        storedKeys = await browser.storage.local.get([
            `${STORAGE_PREFIX}translation_key`,
            `${STORAGE_PREFIX}transcription_key`
        ]) as Record<string, string>;
    } catch (_) {}

    const savedTranslationKey = storedKeys[`${STORAGE_PREFIX}translation_key`] || '';
    const savedTranscriptionKey = storedKeys[`${STORAGE_PREFIX}transcription_key`] || '';

    const savedShowTranscription = localStorage.getItem(`${STORAGE_PREFIX}show_transcription`);
    if (savedShowTranscription !== null) state.showTranscription = savedShowTranscription !== '0';
    const savedShowTranslation = localStorage.getItem(`${STORAGE_PREFIX}show_translation`);
    if (savedShowTranslation !== null) state.showTranslation = savedShowTranslation !== '0';
    const savedHighlightCurrentWord = localStorage.getItem(`${STORAGE_PREFIX}highlight_current_word`);
    if (savedHighlightCurrentWord !== null) state.highlightCurrentWord = savedHighlightCurrentWord !== '0';

    const savedRubyZh = localStorage.getItem(`${STORAGE_PREFIX}ruby_zh`) === '1';

    const savedOpacity = localStorage.getItem(`${STORAGE_PREFIX}sub_bg_opacity`);
    if (savedOpacity !== null) state.subtitleBgOpacity = parseInt(savedOpacity) || DEFAULT_SUBTITLE_BG_OPACITY;

    const savedOverlayBottom = localStorage.getItem(`${STORAGE_PREFIX}overlay_bottom`);
    if (savedOverlayBottom !== null) state.overlayOffsetBottom = parseInt(savedOverlayBottom) || 60;

    panel.innerHTML =
        '<div class="substrata-header">' +
            '<span class="substrata-title">substrata</span>' +
            '<div class="substrata-icons">' +
                '<span id="substrata-nav-settings" title="settings">settings</span>' +
                '<span id="substrata-nav-home" title="back" style="display:none">main</span>' +
                '<span id="substrata-close" title="close">\u00d7</span>' +
            '</div>' +
        '</div>' +
        '<div id="view-home" class="substrata-view active">' +
            '<div class="substrata-row">' +
                '<div class="substrata-row-header">' +
                    '<label class="substrata-check"><input type="checkbox" id="substrata-show-transcription"' + (state.showTranscription ? ' checked' : '') + '><span class="substrata-check-box"></span><span class="substrata-check-text">transcription language</span></label>' +
                    '<span class="substrata-row-actions">' +
                        '<span id="substrata-redo-transcription" class="substrata-redo" title="regenerate">\u21bb</span>' +
                    '</span>' +
                '</div>' +
                '<select id="substrata-transcription-lang" class="substrata-select"></select>' +
            '</div>' +
            '<div class="substrata-row">' +
                '<div class="substrata-row-header">' +
                    '<label class="substrata-check"><input type="checkbox" id="substrata-show-translation"' + (state.showTranslation ? ' checked' : '') + '><span class="substrata-check-box"></span><span class="substrata-check-text">translation language</span></label>' +
                    '<span class="substrata-row-actions">' +
                        '<span id="substrata-redo-translation" class="substrata-redo" title="regenerate">\u21bb</span>' +
                    '</span>' +
                '</div>' +
                '<select id="substrata-translation-lang" class="substrata-select"></select>' +
            '</div>' +
            '<div id="substrata-status" class="substrata-status"></div>' +
        '</div>' +
        '<div id="view-settings" class="substrata-view" style="overflow-y:auto; max-height:300px;">' +
            '<div class="substrata-section">' +
                '<span class="substrata-section-title">general</span>' +
                '<div class="substrata-row">' +
                    '<label class="substrata-check" title="Highlight the currently spoken word in the transcription. Only available when selected YouTube subtitle or AI transcription provides word-level segmentation."><input type="checkbox" id="cfg-highlight-current-word"' + (state.highlightCurrentWord ? ' checked' : '') + '><span class="substrata-check-box"></span><span class="substrata-check-text">highlight current word</span></label>' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">subtitle background opacity</span>' +
                    '<div style="display:flex;align-items:center;">' +
                        '<input type="range" id="cfg-sub-opacity" class="substrata-range" min="0" max="100" value="' + state.subtitleBgOpacity + '">' +
                        '<span id="cfg-sub-opacity-value" class="substrata-range-value">' + state.subtitleBgOpacity + '%</span>' +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<div class="substrata-section">' +
                '<span class="substrata-section-title">transcription</span>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">base URL</span>' +
                    '<input type="text" id="cfg-transcription-url" class="substrata-input" value="' + savedTranscriptionUrl + '" autocomplete="off" data-lpignore="true" data-1p-ignore data-form-type="other">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">API key</span>' +
                    '<input type="text" id="cfg-transcription-key" class="substrata-input substrata-input-masked" value="' + savedTranscriptionKey + '" autocomplete="off" data-lpignore="true" data-1p-ignore data-form-type="other">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">model</span>' +
                    '<input type="text" id="cfg-transcription-model" class="substrata-input" value="' + savedTranscriptionModel + '" autocomplete="off" data-lpignore="true" data-1p-ignore data-form-type="other">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">MB per request</span>' +
                    '<input type="number" id="cfg-transcription-mb" class="substrata-input" value="' + savedTranscriptionMbPerReq + '" min="1" max="25" step="1" title="max megabytes per chunk upload" autocomplete="off">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">max parallel</span>' +
                    '<input type="number" id="cfg-transcription-max-parallel" class="substrata-input" value="' + savedTranscriptionMaxParallel + '" min="1" max="16" step="1" title="concurrent chunk uploads" autocomplete="off">' +
                '</div>' +
            '</div>' +
            '<div class="substrata-section">' +
                '<span class="substrata-section-title">translation</span>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">base URL</span>' +
                    '<input type="text" id="cfg-translation-url" class="substrata-input" value="' + savedTranslationUrl + '" autocomplete="off" data-lpignore="true" data-1p-ignore data-form-type="other">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">API key</span>' +
                    '<input type="text" id="cfg-translation-key" class="substrata-input substrata-input-masked" value="' + savedTranslationKey + '" autocomplete="off" data-lpignore="true" data-1p-ignore data-form-type="other">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">model</span>' +
                    '<input type="text" id="cfg-translation-model" class="substrata-input" value="' + savedTranslationModel + '" autocomplete="off" data-lpignore="true" data-1p-ignore data-form-type="other">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">lines per request</span>' +
                    '<input type="number" id="cfg-translation-batch" class="substrata-input" value="' + (localStorage.getItem(`${STORAGE_PREFIX}translation_batch_size`) || DEFAULT_TRANSLATION_BATCH_SIZE) + '" min="50" step="50" title="subtitle lines sent in each request" autocomplete="off">' +
                '</div>' +
                '<div class="substrata-row">' +
                    '<span class="substrata-label">max parallel</span>' +
                    '<input type="number" id="cfg-translation-max-parallel" class="substrata-input" value="' + savedTranslationMaxParallel + '" min="1" max="16" step="1" title="concurrent translation requests" autocomplete="off">' +
                '</div>' +
            '</div>' +
            '<div class="substrata-section">' +
                '<span class="substrata-section-title">language</span>' +
                '<div class="substrata-lang-group">' +
                    '<span class="substrata-lang-group-title">chinese</span>' +
                    '<div class="substrata-row substrata-lang-row">' +
                        '<label class="substrata-check"><input type="checkbox" id="cfg-ruby-zh"' + (savedRubyZh ? ' checked' : '') + '><span class="substrata-check-box"></span><span class="substrata-check-text">display pinyin</span></label>' +
                    '</div>' +
                '</div>' +
            '</div>' +
        '</div>';

    player.appendChild(panel);

    // Stop YouTube keyboard shortcuts from firing when interacting with the panel
    (['keydown', 'keyup', 'keypress'] as const).forEach((evt) => {
        panel.addEventListener(evt, (e: Event) => { e.stopPropagation(); });
    });

    let overlay = document.getElementById('substrata-overlay');
    let onMouseMove: ((e: MouseEvent) => void) | null = null;
    let onMouseUp: (() => void) | null = null;
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'substrata-overlay';
        overlay.style.bottom = `${state.overlayOffsetBottom}px`;
        overlay.style.setProperty('--substrata-bg-opacity', String(state.subtitleBgOpacity / 100));
        overlay.addEventListener('click', (e: Event) => { e.stopPropagation(); });
        overlay.addEventListener('contextmenu', (e: Event) => { e.stopPropagation(); });

        // Draggable overlay (vertical movement) with text selection support.
        // A small drag threshold distinguishes intentional drags from text selection clicks.
        let isDragging = false;
        let dragStartY = 0;
        let dragStartBottom = 0;
        const dragThresholdPx = 5;
        let dragPending = false;
        overlay.addEventListener('mousedown', (e: MouseEvent) => {
            e.stopPropagation();
            dragPending = true;
            dragStartY = e.clientY;
            dragStartBottom = parseInt(overlay!.style.bottom) || state.overlayOffsetBottom;
        });
        onMouseMove = (e: MouseEvent): void => {
            if (!dragPending && !isDragging) return;
            if (dragPending && Math.abs(e.clientY - dragStartY) >= dragThresholdPx) {
                isDragging = true;
                dragPending = false;
                // Clear any incidental text selection when drag starts
                window.getSelection()?.removeAllRanges();
                overlay!.style.cursor = 'grabbing';
            }
            if (!isDragging) return;
            const deltaY = dragStartY - e.clientY;
            let newBottom = dragStartBottom + deltaY;
            const playerEl = document.getElementById('movie_player');
            const maxBottom = playerEl ? playerEl.clientHeight - overlay!.offsetHeight : Infinity;
            newBottom = Math.max(0, Math.min(newBottom, maxBottom));
            overlay!.style.bottom = `${newBottom}px`;
        };
        onMouseUp = (): void => {
            dragPending = false;
            if (isDragging) {
                isDragging = false;
                overlay!.style.cursor = '';
                state.overlayOffsetBottom = parseInt(overlay!.style.bottom) || 60;
                localStorage.setItem(`${STORAGE_PREFIX}overlay_bottom`, String(state.overlayOffsetBottom));
            }
        };
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);

        player.appendChild(overlay);
    } else {
        overlay.style.bottom = `${state.overlayOffsetBottom}px`;
        overlay.style.setProperty('--substrata-bg-opacity', String(state.subtitleBgOpacity / 100));
    }

    const navHome = document.getElementById('substrata-nav-home')!;
    const navSettings = document.getElementById('substrata-nav-settings')!;
    const viewHome = document.getElementById('view-home')!;
    const viewSettings = document.getElementById('view-settings')!;

    const switchView = (view: string): void => {
        if (view === 'settings') {
            viewHome.classList.remove('active');
            viewSettings.classList.add('active');
            navSettings.style.display = 'none';
            navHome.style.display = 'inline';
        } else {
            viewSettings.classList.remove('active');
            viewHome.classList.add('active');
            navHome.style.display = 'none';
            navSettings.style.display = 'inline';
            populateDropdowns();
        }
    };

    btn.addEventListener('click', togglePanel);
    document.getElementById('substrata-close')!.addEventListener('click', togglePanel);
    navSettings.addEventListener('click', () => { switchView('settings'); });
    navHome.addEventListener('click', () => { switchView('home'); });

    // Click outside panel to close
    const onDocumentClick = (e: MouseEvent): void => {
        if (!state.isPanelOpen) return;
        if (panel.contains(e.target as Node) || btn.contains(e.target as Node)) return;
        togglePanel();
    };
    document.addEventListener('click', onDocumentClick);

    // Store cleanup function to remove document-level listeners on navigation
    state._cleanupUI = (): void => {
        document.removeEventListener('click', onDocumentClick);
        if (onMouseMove) document.removeEventListener('mousemove', onMouseMove);
        if (onMouseUp) document.removeEventListener('mouseup', onMouseUp);
        state._cleanupUI = null;
    };

    // Auto-save settings: immediate for checkboxes/selects/range, debounced for text/number inputs
    const _debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {};
    const debouncedSave = (key: string, getValue: () => string, delay?: number): (() => void) => {
        return () => {
            clearTimeout(_debounceTimers[key]);
            _debounceTimers[key] = setTimeout(() => {
                const val = getValue();
                if (key === `${STORAGE_PREFIX}translation_key` || key === `${STORAGE_PREFIX}transcription_key`) {
                    browser.storage.local.set({ [key]: val });
                } else {
                    localStorage.setItem(key, val);
                }
            }, delay || 500);
        };
    };

    const immediateSave = (key: string, getValue: () => string): (() => void) => {
        return () => {
            const val = getValue();
            localStorage.setItem(key, val);
        };
    };

    // Show toggles on home view — immediate
    document.getElementById('substrata-show-transcription')!.addEventListener('change', function (this: HTMLInputElement) {
        state.showTranscription = this.checked;
        localStorage.setItem(`${STORAGE_PREFIX}show_transcription`, this.checked ? '1' : '0');
        startRenderLoop();
    });
    document.getElementById('substrata-show-translation')!.addEventListener('change', function (this: HTMLInputElement) {
        state.showTranslation = this.checked;
        localStorage.setItem(`${STORAGE_PREFIX}show_translation`, this.checked ? '1' : '0');
        startRenderLoop();
    });
    document.getElementById('cfg-highlight-current-word')!.addEventListener('change', function (this: HTMLInputElement) {
        state.highlightCurrentWord = this.checked;
        localStorage.setItem(`${STORAGE_PREFIX}highlight_current_word`, this.checked ? '1' : '0');
        startRenderLoop();
    });
    document.getElementById('cfg-ruby-zh')!.addEventListener('change', function (this: HTMLInputElement) {
        localStorage.setItem(`${STORAGE_PREFIX}ruby_zh`, this.checked ? '1' : '0');
        startRenderLoop();
    });

    // Opacity slider — immediate
    document.getElementById('cfg-sub-opacity')!.addEventListener('input', function (this: HTMLInputElement) {
        state.subtitleBgOpacity = parseInt(this.value);
        document.getElementById('cfg-sub-opacity-value')!.innerText = `${this.value}%`;
        applyOverlaySettings();
        localStorage.setItem(`${STORAGE_PREFIX}sub_bg_opacity`, this.value);
    });

    // Text/number inputs — debounced
    const inputConfigs = [
        { id: 'cfg-translation-url', key: `${STORAGE_PREFIX}translation_url` },
        { id: 'cfg-translation-key', key: `${STORAGE_PREFIX}translation_key` },
        { id: 'cfg-translation-model', key: `${STORAGE_PREFIX}translation_model` },
        { id: 'cfg-translation-batch', key: `${STORAGE_PREFIX}translation_batch_size` },
        { id: 'cfg-translation-max-parallel', key: `${STORAGE_PREFIX}translation_max_parallel` },
        { id: 'cfg-transcription-url', key: `${STORAGE_PREFIX}transcription_url` },
        { id: 'cfg-transcription-key', key: `${STORAGE_PREFIX}transcription_key` },
        { id: 'cfg-transcription-model', key: `${STORAGE_PREFIX}transcription_model` },
        { id: 'cfg-transcription-mb', key: `${STORAGE_PREFIX}transcription_mb_per_req` },
        { id: 'cfg-transcription-max-parallel', key: `${STORAGE_PREFIX}transcription_max_parallel` },
    ];
    inputConfigs.forEach((cfg) => {
        const el = document.getElementById(cfg.id) as HTMLInputElement | null;
        if (el) {
            el.addEventListener('input', debouncedSave(cfg.key, () => el.value, 500));
        }
    });

    document.getElementById('substrata-redo-transcription')!.addEventListener('click', async () => {
        const val = (document.getElementById('substrata-transcription-lang') as HTMLSelectElement).value;
        if (!val || !val.startsWith('transcription:')) return;
        const langCode = val.split(':')[1];
        delete state.generatedTracks[val];
        Object.keys(state.generatedTracks).forEach((k) => {
            if (!k.startsWith('transcription:')) delete state.generatedTracks[k];
        });
        const currentTranslationVal = (document.getElementById('substrata-translation-lang') as HTMLSelectElement).value;
        if (currentTranslationVal && currentTranslationVal.startsWith('translation:')) state.translationCues = [];
        populateDropdowns();
        await startTranscription(langCode);
    });

    document.getElementById('substrata-redo-translation')!.addEventListener('click', async () => {
        const val = (document.getElementById('substrata-translation-lang') as HTMLSelectElement).value;
         if (!val || !val.startsWith('translation:')) return;
        const langCode = val.split(':')[1];
        delete state.generatedTracks[langCode];
        populateDropdowns();
        state.currentTranslationLanguage = langCode;
        populateDropdowns();
        const cues = await translateSubtitles(langCode);
        state.currentTranslationLanguage = null;
        if (cues) {
            state.translationCues = cues;
            const statusEl = document.getElementById('substrata-status');
            if (statusEl) statusEl.innerText = 'Translation complete!';
            startRenderLoop();
        }
        populateDropdowns();
    });

    (document.getElementById('substrata-transcription-lang') as HTMLSelectElement).addEventListener('change', async function (this: HTMLSelectElement) {
        const value = this.value;
        localStorage.setItem(`${STORAGE_PREFIX}transcription_lang`, value);
        const statusEl = document.getElementById('substrata-status');

        Object.keys(state.generatedTracks).forEach((k) => {
            if (!k.startsWith('transcription:')) delete state.generatedTracks[k];
        });
        const currentTranslationVal = (document.getElementById('substrata-translation-lang') as HTMLSelectElement).value;
        if (currentTranslationVal && currentTranslationVal.startsWith('translation:')) {
            state.translationCues = [];
        }

        if (value.startsWith('transcription:')) {
            const langCode = value.split(':')[1];
            if (state.generatedTracks[`transcription:${langCode}`]) {
                state.transcriptionCues = state.generatedTracks[`transcription:${langCode}`];
                if (statusEl) statusEl.innerText = 'Loaded cached transcription.';
                startRenderLoop();
                populateDropdowns();
            } else {
                await startTranscription(langCode);
            }
        } else {
            const tracks = await getTracks();
            const track = tracks.find((t: CaptionTrack) => t.languageCode === value);
            if (track) {
                state.transcriptionCues = await fetchSubtitles(track);
                if (statusEl) statusEl.innerText = '';
                startRenderLoop();
            }
            populateDropdowns();
        }
    });

    (document.getElementById('substrata-translation-lang') as HTMLSelectElement).addEventListener('change', async function (this: HTMLSelectElement) {
        const value = this.value;
        localStorage.setItem(`${STORAGE_PREFIX}translation_lang`, value);
        const statusEl = document.getElementById('substrata-status');

        if (value === 'none') {
            state.translationCues = [];
            if (statusEl) statusEl.innerText = '';
            startRenderLoop();
        } else if (value.startsWith('translation:')) {
            const langCode = value.split(':')[1];
            if (state.generatedTracks[langCode]) {
                state.translationCues = state.generatedTracks[langCode];
                if (statusEl) statusEl.innerText = 'Loaded cached translation.';
                startRenderLoop();
            } else {
                state.currentTranslationLanguage = langCode;
                populateDropdowns();
                const cues = await translateSubtitles(langCode);
                state.currentTranslationLanguage = null;
                if (cues) {
                    state.translationCues = cues;
                    if (statusEl) statusEl.innerText = 'Translation complete!';
                    startRenderLoop();
                }
                populateDropdowns();
            }
        } else {
            const tracks = await getTracks();
            const track = tracks.find((t: CaptionTrack) => t.languageCode === value);
            if (track) {
                state.translationCues = await fetchSubtitles(track);
                if (statusEl) statusEl.innerText = '';
                startRenderLoop();
            }
        }
    });
};
