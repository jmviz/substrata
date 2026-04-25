import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: 'substrata',
    description:
      'advanced multilingual subtitles for youtube',
    host_permissions: ['https://*.youtube.com/*'],
    permissions: ['nativeMessaging', 'storage'],
    browser_specific_settings: {
      gecko: {
        id: 'substrata@custom.extension',
        strict_min_version: '128.0',
        // Auto-update manifest for self-distributed (unlisted) builds.
        // Firefox checks this URL periodically for new versions.
        update_url:
          'https://github.com/jmviz/substrata/releases/latest/download/updates.json',
      },
    },
  },
});
