export function log(msg: string, data?: unknown): void {
    if (data) console.log('[substrata] ' + msg, data);
    else console.log('[substrata] ' + msg);
}

export function getVideoId(): string | null {
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get('v');
}
