import { state } from '../../utils/state';
import { log, getVideoId } from '../../utils/log';
import {
    STORAGE_PREFIX, DEFAULT_TRANSLATION_URL, DEFAULT_TRANSLATION_MODEL, DEFAULT_TRANSLATION_BATCH_SIZE,
    DEFAULT_TRANSLATION_MAX_PARALLEL, DEFAULT_TRANSCRIPTION_URL, DEFAULT_TRANSCRIPTION_MODEL,
    DEFAULT_TRANSCRIPTION_MAX_PARALLEL, DEFAULT_TRANSCRIPTION_MB_PER_REQ,
    langByBcp47, langByIso, resolveTranscriptionLang
} from '../../utils/constants';
import { parseJson3, parseVtt } from '../../utils/parsers';
import { populateDropdowns } from './ui';
import { startRenderLoop } from './render';
import type { Cue, CaptionTrack, ProgressMessage, NativeTranscribeResult, NativeTranslateResult, TranslationBatch } from '../../utils/types';

const saveToPersistentCache = (key: string, data: Cue[]): void => {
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
};

export const fetchSubtitles = async (track: CaptionTrack | null): Promise<Cue[]> => {
    if (!track) return [];

    if (state.subtitleCache[track.languageCode]) {
        const memCached = state.subtitleCache[track.languageCode];
        log(`Loaded cached YT subtitle: ${track.languageCode}`, memCached);
        return memCached;
    }

    const vid = getVideoId();
    let cacheKey: string | null = null;
    if (vid) {
        cacheKey = `${STORAGE_PREFIX}cache_${vid}_${track.languageCode}`;
        const cached = localStorage.getItem(cacheKey);
        if (cached) {
            try {
                const parsed: Cue[] = JSON.parse(cached);
                log(`Loaded cached YT subtitle: ${track.languageCode}`, parsed);
                state.subtitleCache[track.languageCode] = parsed;
                return parsed;
            } catch(e) {
                console.warn('[substrata] Invalid cache data', e);
            }
        }
    }

    const url = track.baseUrl || track.url;

    if (!url) {
        console.error('[substrata] Track has no URL:', track);
        return [];
    }

    const urlObj = new URL(url);
    urlObj.searchParams.set("c", "WEB");
    urlObj.searchParams.set("fmt", "json3");
    try {
        const res = await fetch(urlObj.toString());
        const json = await res.json();
        log(`Raw YT response [${track.languageCode}]:`, json);
        const parsed = parseJson3(json);
        log(`Downloaded Cues [${track.languageCode}]:`, parsed);
        state.subtitleCache[track.languageCode] = parsed;
        if (cacheKey) saveToPersistentCache(cacheKey, parsed);
        return parsed;
    } catch(e) {
        console.error('[substrata] Failed to fetch/parse JSON3. Trying VTT.', e);
        urlObj.searchParams.set("fmt", "vtt");
        try {
            const res2 = await fetch(urlObj.toString());
            const text = await res2.text();
            log(`Raw YT response [${track.languageCode}] (VTT):`, text);
            const parsedVtt = parseVtt(text);
            log(`Downloaded Cues [${track.languageCode}] (VTT):`, parsedVtt);
            state.subtitleCache[track.languageCode] = parsedVtt;
            if (cacheKey) saveToPersistentCache(cacheKey, parsedVtt);
            return parsedVtt;
        } catch(vttError) {
            console.error('[substrata] Failed to fetch/parse VTT.', vttError);
            return [];
        }
    }
};

export const translateSubtitles = async (targetLangCode: string): Promise<Cue[] | null> => {
    if (state.translationInFlight === targetLangCode) return null;
    state.translationInFlight = targetLangCode;

    const startVideoId = getVideoId();
    state.currentTranslationLanguage = targetLangCode;
    let storedKeys: Record<string, string> = {};
    try { storedKeys = await browser.storage.local.get(`${STORAGE_PREFIX}translation_key`) as Record<string, string>; } catch(_) {}
    const apiKey = storedKeys[`${STORAGE_PREFIX}translation_key`] || '';
    const baseUrl = localStorage.getItem(`${STORAGE_PREFIX}translation_url`) || DEFAULT_TRANSLATION_URL;
    const model = localStorage.getItem(`${STORAGE_PREFIX}translation_model`) || DEFAULT_TRANSLATION_MODEL;
    const statusEl = document.getElementById('substrata-status');

    if (!apiKey) {
        if(statusEl) statusEl.innerText = 'Error: Translation API Key not set.';
        alert('Please set your Translation API Key in the substrata settings first.');
        state.translationInFlight = null;
        return null;
    }

    if (state.transcriptionCues.length === 0) {
        if(statusEl) statusEl.innerText = 'Error: No source subtitles loaded.';
        alert('No source subtitles loaded to translate.');
        state.translationInFlight = null;
        return null;
    }

    const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let spinnerInterval: ReturnType<typeof setInterval> | null = null;
    let spinnerFrame = 0;
    let currentStatusBase = '';

    const startSpinner = (baseText: string): void => {
        currentStatusBase = baseText;
        if (spinnerInterval) clearInterval(spinnerInterval);
        spinnerInterval = setInterval(() => {
            spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
            if (statusEl) statusEl.innerText = `${SPINNER_FRAMES[spinnerFrame]} ${currentStatusBase}`;
        }, 80);
        if (statusEl) statusEl.innerText = `${SPINNER_FRAMES[spinnerFrame]} ${currentStatusBase}`;
    };

    const stopSpinner = (): void => {
        if (spinnerInterval) { clearInterval(spinnerInterval); spinnerInterval = null; }
    };

    startSpinner('Preparing translation...');

    const videoTitle = document.title.replace(' - YouTube', '');
    const descEl = (document.querySelector('#description-inline-expander .ytd-text-inline-expander') || document.querySelector('meta[name="description"]')) as (HTMLElement & { content?: string }) | null;
    let rawDesc = "";

    if (descEl) {
        if (typeof descEl.innerText === 'string') rawDesc = descEl.innerText;
        else if (typeof descEl.textContent === 'string') rawDesc = descEl.textContent;
        else if (typeof descEl.content === 'string') rawDesc = descEl.content;
    }

    const videoDesc = (rawDesc && rawDesc.length > 0) ? rawDesc.substring(0, 500) : "No description available";

    let targetLangName: string = targetLangCode;
    const foundLang = langByBcp47(targetLangCode);
    if (foundLang) targetLangName = foundLang.name;

    const sourceLangValue = localStorage.getItem(`${STORAGE_PREFIX}transcription_lang`);
    let sourceLangName = 'unknown language';
    const sourceLangEntry = resolveTranscriptionLang(sourceLangValue);
    if (sourceLangEntry) {
        sourceLangName = sourceLangEntry.name;
    } else if (state.availableTracks) {
        const t = state.availableTracks.find((tr: CaptionTrack) => tr.languageCode === sourceLangValue);
        if (t) {
            if (t.name && t.name.simpleText) sourceLangName = t.name.simpleText;
            else if (t.languageName && t.languageName.simpleText) sourceLangName = t.languageName.simpleText;
        }
    }

    // Batch size: 1500 lines ≈ 15–38K output tokens depending on language,
    // within Gemini 2.5 Flash's 65K output limit. The native host sends an
    // explicit max_tokens and auto-splits on truncation as a safety net.
    const BATCH_SIZE = parseInt(localStorage.getItem(`${STORAGE_PREFIX}translation_batch_size`) ?? '') || DEFAULT_TRANSLATION_BATCH_SIZE;
    const BATCH_OVERLAP = 5;
    let MAX_PARALLEL = parseInt(localStorage.getItem(`${STORAGE_PREFIX}translation_max_parallel`) ?? '') || DEFAULT_TRANSLATION_MAX_PARALLEL;
    if (!isFinite(MAX_PARALLEL) || MAX_PARALLEL < 1) MAX_PARALLEL = DEFAULT_TRANSLATION_MAX_PARALLEL;
    if (MAX_PARALLEL > 16) MAX_PARALLEL = 16;
    const allCues = state.transcriptionCues;
    const stride = BATCH_SIZE - BATCH_OVERLAP;

    const batches: TranslationBatch[] = [];
    for (let batchStart = 0; batchStart < allCues.length; batchStart += stride) {
        const batchCues = allCues.slice(batchStart, batchStart + BATCH_SIZE);
        const overlapCount = (batches.length === 0) ? 0 : Math.min(BATCH_OVERLAP, batchCues.length);
        batches.push({ cues: batchCues, overlapCount });
    }
    const totalBatches = batches.length;
    let completedBatches = 0;

    const totalLines = allCues.length;
    startSpinner(`${totalBatches} batch${totalBatches > 1 ? 'es' : ''} / ${totalLines} lines — starting...`);

    const progressListener = (msg: ProgressMessage): void => {
        if (msg.type === 'NATIVE_PROGRESS' && msg.stage === 'translate') {
            const text = (msg.message || 'Translating...').replace(/^[\u2800-\u28ff]\s*/, '');
            startSpinner(text);
        }
    };
    browser.runtime.onMessage.addListener(progressListener);

    try {
        const batchResults = new Array<Cue[]>(totalBatches);

        for (let windowStart = 0; windowStart < totalBatches; windowStart += MAX_PARALLEL) {
            const windowEnd = Math.min(windowStart + MAX_PARALLEL, totalBatches);
            const windowSize = windowEnd - windowStart;
            const promises: Promise<void>[] = [];

            const waiting = totalBatches - windowEnd;
            if (totalBatches > 1) {
                startSpinner(`${completedBatches}/${totalBatches} done, ${windowSize} in progress${waiting > 0 ? `, ${waiting} queued` : ''}`);
            }
            console.log(`[substrata] Dispatching parallel window: batches ${windowStart + 1}-${windowEnd} of ${totalBatches} (max parallel: ${MAX_PARALLEL})`);

            for (let bi = windowStart; bi < windowEnd; bi++) {
                promises.push(((batchIdx: number) => {
                    const batch = batches[batchIdx];
                    const batchLabel = totalBatches > 1 ? ` (batch ${batchIdx + 1}/${totalBatches})` : '';

                    console.log(`[substrata] Dispatching translation${batchLabel}: ${batch.cues.length} lines`);

                    const systemPrompt = `You are a professional subtitle translator. Your task is to translate subtitles from ${sourceLangName} into ${targetLangName}.
Video Context: Title: "${videoTitle}". Description: "${videoDesc}".
Input Format: Subtitle lines are provided as a numbered list: [ID] Text.
Output Format: A JSON object with a single key "translations" containing an array of translated strings.
Example: {"translations": ["translated line 1", "translated line 2"]}
The array must contain exactly ${batch.cues.length} elements (one per input line).
Do not include IDs, timestamps, or markdown formatting.`;

                    return browser.runtime.sendMessage({
                        type: 'TRANSLATE_NATIVE',
                        cues: batch.cues,
                        systemPrompt,
                        translateConfig: {
                            apiKey,
                            baseUrl,
                            model
                        }
                    }).then((response: NativeTranslateResult) => {
                        if (!response || response.error) {
                            throw new Error(response ? response.error : 'Unknown error');
                        }
                        console.log(`[substrata] Raw translation response${batchLabel}:`, JSON.parse(JSON.stringify(response)));
                        console.log(`[substrata] Translation batch${batchLabel}: ${response.cues!.length} cues (trimming ${batch.overlapCount} overlap)`);
                        completedBatches++;
                        const inFlight = Math.min(MAX_PARALLEL, totalBatches - completedBatches);
                        const queued = totalBatches - completedBatches - inFlight;
                        let progressText = `${completedBatches}/${totalBatches} done`;
                        if (inFlight > 0) progressText += `, ${inFlight} in progress`;
                        if (queued > 0) progressText += `, ${queued} queued`;
                        startSpinner(progressText);
                        batchResults[batchIdx] = response.cues!.slice(batch.overlapCount);
                    });
                })(bi));
            }

            await Promise.all(promises);
        }

        let allTranslatedCues: Cue[] = [];
        for (let ri = 0; ri < batchResults.length; ri++) {
            allTranslatedCues = allTranslatedCues.concat(batchResults[ri]);
        }

        console.log(`[substrata] Final combined translation: ${allTranslatedCues.length} cues from ${totalBatches} batches`);
        stopSpinner();
        if(statusEl) statusEl.innerText = `Translation complete! (${allTranslatedCues.length} lines)`;

        const currentVid = getVideoId();
        if (currentVid !== startVideoId) {
            console.warn('[substrata] Video changed during translation, discarding result');
            state.currentTranslationLanguage = null;
            state.translationInFlight = null;
            return null;
        }
        state.generatedTracks[targetLangCode] = allTranslatedCues;
        if (currentVid) saveToPersistentCache(`${STORAGE_PREFIX}cache_${currentVid}_translation:${targetLangCode}`, allTranslatedCues);
        state.currentTranslationLanguage = null;
        populateDropdowns();
        return allTranslatedCues;

    } catch (e) {
        console.error('[substrata LLM error]', e);
        const errMsg = (e as Error).message || String(e);
        console.error(`[substrata] Translation failed for ${targetLangName} (${targetLangCode})`);
        console.error(`[substrata] Model: ${model}, Base URL: ${baseUrl}`);
        console.error(`[substrata] Source cues count: ${allCues.length}`);
        stopSpinner();
        let displayMsg = errMsg;
        try {
            const parsed = JSON.parse(errMsg.replace(/^[^{]*/, ''));
            displayMsg = JSON.stringify(parsed, null, 2);
        } catch(_) {
            try {
                const idx = errMsg.indexOf('{');
                if (idx >= 0) {
                    const parsed2 = JSON.parse(errMsg.substring(idx));
                    displayMsg = `${errMsg.substring(0, idx)}\n${JSON.stringify(parsed2, null, 2)}`;
                }
            } catch(_) {}
        }
        if(statusEl) statusEl.innerText = `Translation error: ${displayMsg}`;
        state.currentTranslationLanguage = null;
        return null;
    } finally {
        stopSpinner();
        browser.runtime.onMessage.removeListener(progressListener);
        state.translationInFlight = null;
    }
};

export const startTranscription = async (langCode: string): Promise<void> => {
    if (state.isTranscribing) return;

    let storedKeys: Record<string, string> = {};
    try { storedKeys = await browser.storage.local.get(`${STORAGE_PREFIX}transcription_key`) as Record<string, string>; } catch(_) {}
    const apiKey = storedKeys[`${STORAGE_PREFIX}transcription_key`] || '';
    const baseUrl = localStorage.getItem(`${STORAGE_PREFIX}transcription_url`) || DEFAULT_TRANSCRIPTION_URL;
    const model = localStorage.getItem(`${STORAGE_PREFIX}transcription_model`) || DEFAULT_TRANSCRIPTION_MODEL;
    let maxParallel = parseInt(localStorage.getItem(`${STORAGE_PREFIX}transcription_max_parallel`) ?? '') || DEFAULT_TRANSCRIPTION_MAX_PARALLEL;
    if (!isFinite(maxParallel) || maxParallel < 1) maxParallel = DEFAULT_TRANSCRIPTION_MAX_PARALLEL;
    if (maxParallel > 16) maxParallel = 16;
    const statusEl = document.getElementById('substrata-status');

    if (!apiKey) {
        console.warn('[substrata] Transcription API key not configured');
        if (statusEl) statusEl.innerText = 'Error: Transcription API Key not set.';
        alert('Please set your Transcription API Key in the substrata settings first.');
        return;
    }

    const videoId = getVideoId();
    if (!videoId) {
        console.warn('[substrata] No video ID found in URL');
        if (statusEl) statusEl.innerText = 'Error: No video ID found.';
        return;
    }

    const videoTitle = document.title.replace(' - YouTube', '');
    const descEl = (document.querySelector('#description-inline-expander .ytd-text-inline-expander') || document.querySelector('meta[name="description"]')) as (HTMLElement & { content?: string }) | null;
    let rawDesc = '';
    if (descEl) {
        if (typeof descEl.innerText === 'string') rawDesc = descEl.innerText;
        else if (typeof descEl.textContent === 'string') rawDesc = descEl.textContent;
        else if (typeof descEl.content === 'string') rawDesc = descEl.content;
    }
    const videoDesc = (rawDesc && rawDesc.length > 0) ? rawDesc.substring(0, 500) : '';
    let prompt = `Transcribe the audio from this YouTube video. Title: ${videoTitle}`;
    if (videoDesc) prompt += `. Description: ${videoDesc}`;

    const langEntry = langByBcp47(langCode) || langByIso(langCode);
    const whisperLang = (langEntry && langEntry.iso) ? langEntry.iso.code : langCode;
    if (langEntry && langEntry.whisper_variant_prompt) {
        prompt = `${langEntry.whisper_variant_prompt}\n${prompt}`;
    }

    log(`Starting transcription for videoId=${videoId} lang=${langCode} (whisper=${whisperLang})`);
    state.isTranscribing = true;
    state.currentTranscriptionLanguage = langCode;
    populateDropdowns();

    const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let spinnerInterval: ReturnType<typeof setInterval> | null = null;
    let spinnerFrame = 0;
    let currentStatusBase = '';

    const startSpinner = (baseText: string): void => {
        currentStatusBase = baseText;
        if (spinnerInterval) clearInterval(spinnerInterval);
        spinnerInterval = setInterval(() => {
            spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
            if (statusEl) statusEl.innerText = `${SPINNER_FRAMES[spinnerFrame]} ${currentStatusBase}`;
        }, 80);
        if (statusEl) statusEl.innerText = `${SPINNER_FRAMES[spinnerFrame]} ${currentStatusBase}`;
    };

    const stopSpinner = (): void => {
        if (spinnerInterval) { clearInterval(spinnerInterval); spinnerInterval = null; }
    };

    const progressListener = (msg: ProgressMessage): void => {
        if (msg.type === 'NATIVE_PROGRESS') {
            if (msg.stage === 'transcribe_raw') {
                console.log(`[substrata] ${msg.message}:`, msg.raw);
                return;
            }
            const detail = msg.percent != null
                ? `[${msg.stage}] ${msg.percent}% ${msg.speed || ''}`
                : `[${msg.stage}] ${msg.message || ''}`;
            log(`Native progress: ${detail}`);

            if (statusEl) {
                if (msg.stage === 'download' && msg.percent != null) {
                    stopSpinner();
                    statusEl.innerText = `Downloading: ${msg.percent}% ${msg.speed || ''}`;
                } else if (msg.stage === 'download') {
                    stopSpinner();
                    statusEl.innerText = msg.message || 'Downloading...';
                } else if (msg.stage === 'compress') {
                    startSpinner(msg.message || 'Compressing audio...');
                } else if (msg.stage === 'transcribe') {
                    const text = (msg.message || 'Transcribing...').replace(/^[\u2800-\u28ff]\s*/, '');
                    startSpinner(text);
                } else {
                    startSpinner(msg.message || msg.stage);
                }
            }
        }
    };
    browser.runtime.onMessage.addListener(progressListener);

    try {
        if (statusEl) statusEl.innerText = 'Connecting to native host...';
        const response = await browser.runtime.sendMessage({
            type: 'TRANSCRIBE_NATIVE',
            videoId,
            whisperConfig: {
                apiKey,
                baseUrl,
                model,
                language: whisperLang || null,
                prompt,
                maxParallel,
                mbPerReq: parseInt(localStorage.getItem(`${STORAGE_PREFIX}transcription_mb_per_req`) ?? '') || DEFAULT_TRANSCRIPTION_MB_PER_REQ
            }
        }) as NativeTranscribeResult;

        if (!response || response.error) {
            throw new Error(response ? response.error : 'Unknown error');
        }

        log(`Received ${response.cues ? response.cues.length : 0} cues`, response.cues);

        if (response.cues && response.cues.length > 0) {
            if (getVideoId() !== videoId) {
                console.warn('[substrata] Video changed during transcription, discarding result');
            } else {
                state.generatedTracks[`transcription:${langCode}`] = response.cues;
                saveToPersistentCache(`${STORAGE_PREFIX}cache_${videoId}_transcription:${langCode}`, response.cues);
                state.transcriptionCues = response.cues;
                startRenderLoop();
                if (statusEl) statusEl.innerText = `Transcription complete! (${response.cues.length} cues)`;
            }
        } else {
            if (statusEl) statusEl.innerText = 'No transcription results.';
        }

    } catch (err) {
        console.error('[substrata] Transcription failed:', err);
        let displayErr = (err as Error).message;
        try {
            const idx = displayErr.indexOf('{');
            if (idx >= 0) {
                const parsed = JSON.parse(displayErr.substring(idx));
                displayErr = `${displayErr.substring(0, idx)}\n${JSON.stringify(parsed, null, 2)}`;
            }
        } catch(_) {}
        if (statusEl) statusEl.innerText = `Error: ${displayErr}`;
    } finally {
        stopSpinner();
        browser.runtime.onMessage.removeListener(progressListener);
        state.isTranscribing = false;
        state.currentTranscriptionLanguage = null;
        if (getVideoId() === videoId) populateDropdowns();
    }
};

export const restoreGeneratedTracksFromCache = (): void => {
    const vid = getVideoId();
    if (!vid) return;

    const cacheKeys: string[] = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}cache_keys`) || '[]');
    const prefix = `${STORAGE_PREFIX}cache_${vid}_`;

    cacheKeys.forEach((key: string) => {
        if (!key.startsWith(prefix)) return;
        const suffix = key.substring(prefix.length);
        if (!suffix.startsWith('translation:') && !suffix.startsWith('transcription:')) return;

        try {
            const data = localStorage.getItem(key);
            if (data) {
                const cues: Cue[] = JSON.parse(data);
                if (suffix.startsWith('translation:')) {
                    const langCode = suffix.substring(12);
                    state.generatedTracks[langCode] = cues;
                } else {
                    state.generatedTracks[suffix] = cues;
                }
                const restoredWordsCount = cues.reduce((n: number, c: Cue) => n + (c.words ? c.words.length : 0), 0);
                log(`Restored from cache: ${suffix} (${cues.length} cues, ${restoredWordsCount} words)`, cues);
            }
        } catch(e) {
            console.warn('[substrata] Failed to restore cached track:', key, e);
        }
    });
};
