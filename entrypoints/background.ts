import type { Browser } from 'wxt/browser';
import type { ExtensionMessage, NativeTranscribeResult, NativeTranslateResult, ProgressMessage } from '../utils/types';

interface NativeProgressResponse {
    type: 'progress';
    stage: string;
    percent?: number;
    speed?: string;
    message?: string;
    raw?: unknown;
}

type NativeResponse = NativeProgressResponse | NativeTranscribeResult | NativeTranslateResult;

export default defineBackground(() => {
    console.log('[substrata] Background service worker loaded.');

    const NATIVE_HOST = 'substrata_host';

    function sendNativeMessage(msg: Record<string, unknown>, tabId: number | null): Promise<NativeResponse> {
        return new Promise((resolve, reject) => {
            const port = browser.runtime.connectNative(NATIVE_HOST);
            let settled = false;

            port.onMessage.addListener((response: NativeResponse) => {
                // Progress updates (non-final)
                if ('type' in response && response.type === 'progress') {
                    const detail = response.percent != null
                        ? `[${response.stage}] ${response.percent}% ${response.speed || ''}`
                        : `[${response.stage}] ${response.message || ''}`;
                    console.log('[substrata] Native progress:', detail);

                    if (tabId) {
                        const progressMsg: ProgressMessage = {
                            type: 'NATIVE_PROGRESS',
                            stage: response.stage,
                            percent: response.percent,
                            speed: response.speed,
                            message: response.message,
                        };
                        browser.tabs.sendMessage(tabId, progressMsg).catch(() => {});
                    }
                    return;
                }

                // Final result
                settled = true;
                port.disconnect();
                resolve(response);
            });

            port.onDisconnect.addListener(() => {
                if (!settled) {
                    const err = browser.runtime.lastError;
                    reject(new Error(err ? (err as { message?: string }).message : 'Native host disconnected without response'));
                }
            });

            port.postMessage(msg);
        });
    }

    browser.runtime.onMessage.addListener((message: ExtensionMessage, sender: Browser.runtime.MessageSender) => {
        if (message.type === 'PING') {
            return Promise.resolve({ status: 'PONG' });
        }

        if (message.type === 'TRANSCRIBE_NATIVE') {
            const tabId = sender.tab?.id ?? null;
            console.log(`[substrata] Sending to native host: videoId=${message.videoId}, tabId=${tabId}`);
            return sendNativeMessage({
                type: 'TRANSCRIBE_NATIVE',
                videoId: message.videoId,
                whisperConfig: message.whisperConfig,
            }, tabId)
                .then((result) => {
                    const r = result as NativeTranscribeResult;
                    console.log('[substrata] Native host result:', r.error || (r.cues ? r.cues.length + ' cues' : 'unknown'));
                    return result;
                })
                .catch((err: Error) => {
                    console.error('[substrata] Native messaging failed:', err);
                    return { error: err.message };
                });
        }

        if (message.type === 'TRANSLATE_NATIVE') {
            const tabId = sender.tab?.id ?? null;
            console.log(`[substrata] Sending translate to native host, tabId=${tabId}`);
            return sendNativeMessage({
                type: 'TRANSLATE_NATIVE',
                cues: message.cues,
                systemPrompt: message.systemPrompt,
                translateConfig: message.translateConfig,
            }, tabId)
                .then((result) => {
                    const r = result as NativeTranslateResult;
                    console.log('[substrata] Native translate result:', r.error || (r.cues ? r.cues.length + ' cues' : 'unknown'));
                    return result;
                })
                .catch((err: Error) => {
                    console.error('[substrata] Native translate failed:', err);
                    return { error: err.message };
                });
        }
    });
});
