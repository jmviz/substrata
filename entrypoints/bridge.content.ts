import type { CaptionTrack } from '../utils/types';

// Minimal interface for YouTube's internal player API (untyped)
interface MoviePlayer extends HTMLElement {
    getAudioTrack?: () => { captionTracks?: CaptionTrack[] } | null;
}

export default defineContentScript({
    matches: ['https://www.youtube.com/*'],
    world: 'MAIN',
    runAt: 'document_idle',

    main() {
        const TAG = '[substrata bridge]';

        document.addEventListener('SUBSTRATA_GET_TRACKS', () => {
            const player = document.querySelector('#movie_player') as MoviePlayer | null;
            let tracks: CaptionTrack[] = [];
            if (player && player.getAudioTrack) {
                try {
                    const audioTrack = player.getAudioTrack();
                    if (audioTrack && audioTrack.captionTracks) {
                        tracks = audioTrack.captionTracks;
                    }
                } catch (e) {
                    console.error(TAG, 'Error getting tracks:', e);
                }
            }
            console.log(TAG, 'Returning', tracks.length, 'caption tracks');
            document.dispatchEvent(new CustomEvent('SUBSTRATA_TRACKS_DATA', { detail: JSON.stringify(tracks) }));
        });

        console.log(TAG, 'Loaded in MAIN world.');
    },
});
