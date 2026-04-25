// Core subtitle data

export interface Word {
  text: string;
  startMs: number;
  endMs: number;
  prefix?: string;
}

export interface Cue {
  startMs: number;
  endMs: number;
  text: string;
  words?: Word[];
}

// Language system

export interface IsoInfo {
  code: string | null;
  whisper: boolean;
}

export interface Language {
  name: string;
  iso: IsoInfo;
  bcp47: string | null;
  iso_default?: boolean;
  whisper_variant_prompt?: string;
}

// YouTube caption track (from bridge via internal player API)

export interface CaptionTrack {
  languageCode: string;
  baseUrl?: string;
  url?: string;
  kind?: string;
  isDefault?: boolean;
  name?: { simpleText?: string };
  languageName?: { simpleText?: string };
}

// Native messaging protocol

export interface PingMessage {
  type: 'PING';
}

export interface TranscribeMessage {
  type: 'TRANSCRIBE_NATIVE';
  videoId: string;
  whisperConfig: WhisperConfig;
}

export interface TranslateMessage {
  type: 'TRANSLATE_NATIVE';
  cues: Cue[];
  systemPrompt: string;
  translateConfig: TranslateConfig;
}

export interface ProgressMessage {
  type: 'NATIVE_PROGRESS';
  stage: string;
  percent?: number;
  speed?: string;
  message?: string;
  raw?: unknown;
}

export type ExtensionMessage =
  | PingMessage
  | TranscribeMessage
  | TranslateMessage
  | ProgressMessage;

export interface WhisperConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  language?: string | null;
  prompt?: string;
  maxParallel?: number;
  mbPerReq?: number;
}

export interface TranslateConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface NativeTranscribeResult {
  cues?: Cue[];
  error?: string;
}

export interface NativeTranslateResult {
  cues?: Cue[];
  error?: string;
}

// State singleton

export interface AppState {
  activeInterval: ReturnType<typeof setInterval> | null;
  initInterval: ReturnType<typeof setInterval> | null;
  transcriptionCues: Cue[];
  translationCues: Cue[];
  availableTracks: CaptionTrack[];
  generatedTracks: Record<string, Cue[]>;
  subtitleCache: Record<string, Cue[]>;
  isPanelOpen: boolean;
  currentTranslationLanguage: string | null;
  currentTranscriptionLanguage: string | null;
  showTranscription: boolean;
  showTranslation: boolean;
  highlightCurrentWord: boolean;
  isTranscribing: boolean;
  translationInFlight: string | null;
  overlayOffsetBottom: number;
  subtitleBgOpacity: number;
  _cleanupUI: (() => void) | null;
}

// Translation batch (internal to api.ts)

export interface TranslationBatch {
  cues: Cue[];
  overlapCount: number;
}

// YouTube JSON3 format shapes (for parsing)

export interface Json3Segment {
  utf8?: string;
  tOffsetMs?: number;
}

export interface Json3Event {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: Json3Segment[];
  aAppend?: number;
}

export interface Json3Data {
  events?: Json3Event[];
}
