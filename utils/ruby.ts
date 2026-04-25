import { html as pinyinHtml } from 'pinyin-pro';
import { STORAGE_PREFIX } from './constants';

type RubyProvider = (text: string) => string;

const RUBY_PROVIDERS: Record<string, RubyProvider> = {};

export function registerRubyProvider(isoCode: string, provider: RubyProvider): void {
    RUBY_PROVIDERS[isoCode] = provider;
}

export function applyRuby(text: string, isoCode: string | null): string {
    if (!text || !isoCode) return text;
    const provider = RUBY_PROVIDERS[isoCode];
    if (!provider) return text;
    const key = STORAGE_PREFIX + 'ruby_' + isoCode;
    if (localStorage.getItem(key) !== '1') return text;
    return provider(text);
}

// Chinese Pinyin provider
registerRubyProvider('zh', (text: string) => {
    return pinyinHtml(text, {
        resultClass: 'substrata-ruby-item',
        chineseClass: 'substrata-ruby-zh',
        pinyinClass: 'substrata-ruby-py',
        toneType: 'symbol',
        rp: true,
        wrapNonChinese: false
    });
});
