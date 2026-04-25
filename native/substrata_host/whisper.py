"""Whisper-compatible transcription API client."""

import concurrent.futures
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

import httpx

WHISPER_FORMATS = {"flac", "mp3", "mp4", "mpeg", "mpga", "m4a", "ogg", "wav", "webm"}

MIME_TYPES = {
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".webm": "audio/webm",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
}

TARGET_BITRATE_BPS = 24_000
TARGET_SAMPLE_RATE_HZ = 48_000
TARGET_CHANNELS = 1
MAX_SINGLE_UPLOAD_MEGABYTES = 1
MAX_SINGLE_UPLOAD_BYTES = MAX_SINGLE_UPLOAD_MEGABYTES * 1024 * 1024
CHUNK_OVERLAP_SECONDS = 10
CHUNK_UPLOAD_HEADROOM_RATIO = 0.90
MIN_CHUNK_LENGTH_SECONDS = 15
CHUNK_MAX_PARALLEL_UPLOADS = 4
DEFAULT_MAX_API_ATTEMPTS = 3

TARGET_OUTPUT_EXT = ".ogg"
TARGET_OUTPUT_CODEC = "libopus"

MAX_CUE_DURATION_MS = 7_000
MIN_CUE_DURATION_MS = 833  # 5/6 second (Netflix spec)
MAX_CUE_TEXT_CHARS = 84  # 42 chars/line × 2 lines
DUPLICATE_WORD_OVERLAP_THRESHOLD = 0.6
MIN_GAP_MS = 1

MIN_HALLUCINATION_RUN = 5
HALLUCINATION_TS_EPSILON = 0.01  # seconds


def _noop_progress(stage, message, percent=None, raw=None):
    pass


def _strip_hallucinated_words(words):
    """Remove runs of words with collapsed timestamps (hallucination artifacts).

    Whisper's decoder can get stuck at segment boundaries, emitting dozens of
    fabricated words all sharing the exact same timestamp.  Real speech never
    produces MIN_HALLUCINATION_RUN+ consecutive words at the same millisecond,
    so this signal is virtually false-positive-free.

    Returns (filtered_words, stripped_count).
    """
    if not words:
        return words, 0

    filtered = []
    run_start = 0
    total_stripped = 0

    i = 0
    while i < len(words):
        run_start = i
        anchor = float(words[i].get("start", -1))
        # Extend run while consecutive words share the same start timestamp.
        j = i + 1
        while j < len(words):
            s = float(words[j].get("start", -2))
            if abs(s - anchor) <= HALLUCINATION_TS_EPSILON:
                j += 1
            else:
                break

        run_len = j - run_start
        if run_len >= MIN_HALLUCINATION_RUN:
            total_stripped += run_len
            ts = round(anchor, 3)
            print(
                f"[substrata whisper] Stripped {run_len} hallucinated words "
                f"(collapsed at {ts}s)",
                file=sys.stderr,
            )
        else:
            filtered.extend(words[run_start:j])
        i = j

    return filtered, total_stripped


def _annotate_words_with_segment_text(seg_text, seg_words):
    """Attach punctuation context from *seg_text* to each word entry.

    Walks through *seg_text* matching each word in *seg_words* in order.
    Each word gets a ``prefix`` key containing any characters (commas,
    spaces, etc.) that appeared between the previous match and this one.
    The annotation travels with the word through splitting and
    normalisation, so punctuation is never lost.
    """
    if not seg_text or not seg_words:
        return

    pos = 0
    for word in seg_words:
        wt = word.get("text", "").strip()
        if not wt:
            word["prefix"] = ""
            continue
        idx = seg_text.find(wt, pos)
        if idx >= 0:
            word["prefix"] = seg_text[pos:idx]
            pos = idx + len(wt)
        else:
            # Word diverges from segment text — use space as fallback.
            word["prefix"] = " " if pos > 0 else ""


def _text_from_annotated_words(words):
    """Build display text from words carrying ``prefix`` annotations.

    The first word's prefix is always skipped (a standalone cue should
    not begin with a comma or other inter-sentence punctuation).
    Missing prefixes default to ``" "`` which keeps the existing
    space-joined behaviour for the words-only code path.
    """
    if not words:
        return ""
    parts = []
    for w in words:
        wt = w.get("text", "").strip()
        if not wt:
            continue
        if not parts:
            # First visible word — skip prefix.
            parts.append(wt)
        else:
            prefix = w.get("prefix", " ")
            parts.append(prefix + wt)
    return "".join(parts).strip()


def _resolve_binary(name):
    """Resolve external tool paths robustly for native-host runtime."""

    def is_runnable(path, version_args=None):
        if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
            return False
        try:
            args = [path] + (version_args or ["-version"])
            probe = subprocess.run(
                args,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
            return probe.returncode == 0
        except (subprocess.TimeoutExpired, OSError):
            return False

    # Prefer venv-local links created by install.sh.
    venv_bin = os.path.dirname(sys.executable)
    venv_tool = os.path.join(venv_bin, name)
    if is_runnable(venv_tool):
        return venv_tool

    # Prefer common Homebrew paths on macOS.
    preferred_candidates = [
        f"/opt/homebrew/bin/{name}",
        f"/usr/local/bin/{name}",
    ]
    for path in preferred_candidates:
        if is_runnable(path):
            return path

    found = shutil.which(name)
    if is_runnable(found):
        return found

    fallback = f"/usr/bin/{name}"
    if is_runnable(fallback):
        return fallback

    return None


def build_transcription_params(model, language=None, prompt=None):
    """Build request data params appropriate for the model.

    - whisper-1, Groq whisper-large-v3*: support verbose_json + word timestamps
    - gpt-4o-transcribe / gpt-4o-mini-transcribe: only support json (no timestamps)

    Returns a dict of form-data fields for the multipart upload.
    Array params use the ``[]`` suffix with a Python list so httpx sends
    repeated multipart fields (the convention the OpenAI API expects).
    """
    if "gpt-4o" in model:
        params = {"model": model, "response_format": "json"}
    else:
        params = {
            "model": model,
            "response_format": "verbose_json",
            "timestamp_granularities[]": ["word", "segment"],
        }

    if language:
        params["language"] = language

    if prompt:
        # OpenAI docs mention a 224-token prompt limit; trim very long input.
        params["prompt"] = prompt[:1200]

    return params


def parse_cues(result):
    """Parse any Whisper-compatible transcription response into cues.

    Handles:
      - verbose_json words (word timestamps): {words: [{word, start, end}]}
      - verbose_json segments (whisper-1, Groq whisper): {segments: [{start, end, text, ...}]}
      - diarized segments (gpt-4o-transcribe-diarize): {segments: [{start, end, text, speaker, ...}]}
      - plain json (gpt-4o-transcribe): {text: "..."}

    When word-level timestamps are available, cues are built from words
    grouped into segments, with per-word timing preserved.
    """
    cues = []

    if "words" in result and result["words"]:
        # Strip hallucinated word runs (collapsed timestamps at segment
        # boundaries) before any further processing.
        raw_words, stripped = _strip_hallucinated_words(result["words"])

        if "segments" in result and result["segments"]:
            segments = result["segments"]

            # Assign each word to exactly one segment (the tightest
            # fit) so that chunk-overlap never duplicates a word
            # across cues.
            word_seg = [None] * len(raw_words)
            for w_i, w in enumerate(raw_words):
                best_idx = None
                best_span = float("inf")
                best_seg_start = -1.0
                for s_i, seg in enumerate(segments):
                    if (
                        w["start"] >= seg["start"] - 0.01
                        and w["start"] < seg["end"] + 0.01
                    ):
                        span = seg["end"] - seg["start"]
                        # Prefer tightest segment; on tie, prefer the one
                        # starting later (word at a boundary belongs to
                        # the segment it begins, not the one it ends).
                        if span < best_span or (
                            span == best_span
                            and seg["start"] > best_seg_start
                        ):
                            best_idx = s_i
                            best_span = span
                            best_seg_start = seg["start"]
                word_seg[w_i] = best_idx

            seg_word_map = {}
            for w_i, s_i in enumerate(word_seg):
                if s_i is not None:
                    seg_word_map.setdefault(s_i, []).append(w_i)

            for s_i, seg in enumerate(segments):
                seg_text = seg.get("text", "").strip()
                if not seg_text:
                    continue
                seg_start = seg["start"] * 1000
                seg_end = seg["end"] * 1000
                speaker = seg.get("speaker")
                w_indices = seg_word_map.get(s_i, [])
                seg_words = [
                    {
                        "text": raw_words[i]["word"].strip(),
                        "startMs": raw_words[i]["start"] * 1000,
                        "endMs": raw_words[i]["end"] * 1000,
                    }
                    for i in w_indices
                    if raw_words[i]["word"].strip()
                ]
                if not seg_words:
                    continue
                _annotate_words_with_segment_text(seg_text, seg_words)
                text = _text_from_annotated_words(seg_words)
                if not text:
                    continue
                if speaker:
                    text = f"[{speaker}] {text}"
                cues.append(
                    {
                        "start": seg_start,
                        "end": seg_end,
                        "text": text,
                        "words": seg_words,
                    }
                )
        else:
            # No segments — group words into natural phrase cues
            # based on timing gaps, text length, and duration limits.
            phrase_words = []
            phrase_text = []
            phrase_start = None

            for word in raw_words:
                w_text = word["word"].strip()
                if not w_text:
                    continue
                w_start = word["start"] * 1000
                w_end = word["end"] * 1000

                if phrase_start is None:
                    phrase_start = w_start

                # Decide whether to split into a new phrase
                should_split = False
                if phrase_words:
                    gap_ms = w_start - phrase_words[-1]["endMs"]
                    new_text = " ".join(phrase_text + [w_text])
                    duration = w_end - phrase_start
                    should_split = (
                        gap_ms > 400
                        or len(new_text) > MAX_CUE_TEXT_CHARS
                        or duration > MAX_CUE_DURATION_MS
                    )

                if should_split and phrase_words:
                    cues.append(
                        {
                            "start": phrase_start,
                            "end": phrase_words[-1]["endMs"],
                            "text": " ".join(phrase_text),
                            "words": list(phrase_words),
                        }
                    )
                    phrase_words = []
                    phrase_text = []
                    phrase_start = w_start

                phrase_words.append(
                    {"text": w_text, "startMs": w_start, "endMs": w_end}
                )
                phrase_text.append(w_text)

            if phrase_words:
                cues.append(
                    {
                        "start": phrase_start,
                        "end": phrase_words[-1]["endMs"],
                        "text": " ".join(phrase_text),
                        "words": list(phrase_words),
                    }
                )
    elif "segments" in result and result["segments"]:
        for seg in result["segments"]:
            text = seg.get("text", "").strip()
            if not text:
                continue
            speaker = seg.get("speaker")
            if speaker:
                text = f"[{speaker}] {text}"
            cues.append(
                {
                    "start": seg["start"] * 1000,
                    "end": seg["end"] * 1000,
                    "text": text,
                }
            )
    elif "text" in result:
        duration = result.get("duration", 0)
        cues.append(
            {
                "start": 0,
                "end": duration * 1000,
                "text": result["text"],
            }
        )

    normalized = _normalize_cues(cues)
    output = []
    for cue in normalized:
        entry = {
            "startMs": cue["start"],
            "endMs": cue["end"],
            "text": cue["text"],
        }
        if "words" in cue and cue["words"]:
            entry["words"] = cue["words"]
        output.append(entry)
    return output


def _split_text_for_cues(text):
    """Split long text at natural punctuation/word boundaries.

    Returns a list of strings, each at most MAX_CUE_TEXT_CHARS characters.
    Prefers splitting at sentence-ending punctuation, then clause
    boundaries, then word boundaries.
    """
    cleaned = " ".join((text or "").split())
    if not cleaned:
        return []
    if len(cleaned) <= MAX_CUE_TEXT_CHARS:
        return [cleaned]

    min_pos = MAX_CUE_TEXT_CHARS // 3  # avoid very short leading fragments
    parts = []
    remaining = cleaned
    while remaining:
        if len(remaining) <= MAX_CUE_TEXT_CHARS:
            parts.append(remaining.strip())
            break

        window = remaining[:MAX_CUE_TEXT_CHARS]

        # 1. Sentence-ending punctuation
        punct = max(window.rfind(". "), window.rfind("? "), window.rfind("! "))
        if punct >= min_pos:
            split_at = punct + 1
        else:
            # 2. Clause-level punctuation
            clause = max(window.rfind(", "), window.rfind("; "), window.rfind(": "))
            if clause >= min_pos:
                split_at = clause + 1
            else:
                # 3. Last word boundary
                space = window.rfind(" ")
                split_at = space if space > 0 else MAX_CUE_TEXT_CHARS

        left = remaining[:split_at].strip()
        if left:
            parts.append(left)
        remaining = remaining[split_at:].strip()

    return parts


def _split_cue(cue):
    """Split a cue that exceeds text length or duration limits.

    All resulting sub-cues stay within the original cue's time range.
    Time is allocated proportionally by character count and scaled down
    if the minimum-duration floor would push sub-cues past the end.
    """
    text = " ".join((cue["text"] or "").split())
    if not text:
        return []

    start = int(round(float(cue["start"])))
    end = int(round(float(cue["end"])))
    if end <= start:
        end = start + MIN_CUE_DURATION_MS

    duration = end - start
    text_fits = len(text) <= MAX_CUE_TEXT_CHARS
    time_fits = duration <= MAX_CUE_DURATION_MS

    if text_fits and time_fits:
        entry = {"start": start, "end": end, "text": text}
        if "words" in cue and cue["words"]:
            entry["words"] = cue["words"]
        return [entry]

    # If we have word-level timing, split along word boundaries to preserve it.
    cue_words = cue.get("words") or []
    if cue_words:
        return _split_cue_with_words(cue_words, start, end)

    # Split text into display-sized parts.
    parts = _split_text_for_cues(text)

    # If text already fits but duration is too long, split by time.
    if len(parts) <= 1 and not time_fits:
        words = text.split()
        n_chunks = max(2, -(-duration // MAX_CUE_DURATION_MS))
        if len(words) >= n_chunks:
            chunk_size = -(-len(words) // n_chunks)
            parts = []
            for i in range(0, len(words), chunk_size):
                p = " ".join(words[i : i + chunk_size])
                if p:
                    parts.append(p)

    if len(parts) <= 1:
        return [{"start": start, "end": end, "text": parts[0] if parts else text}]

    # Proportional time allocation, scaled to stay within the original range.
    total_chars = sum(max(1, len(p)) for p in parts)
    raw_allocs = [
        max(MIN_CUE_DURATION_MS, int(round(duration * max(1, len(p)) / total_chars)))
        for p in parts
    ]
    total_alloc = sum(raw_allocs)
    if total_alloc > duration > 0:
        scale = duration / total_alloc
        raw_allocs = [max(1, int(round(a * scale))) for a in raw_allocs]

    result = []
    pos = start
    for i, (part_text, alloc) in enumerate(zip(parts, raw_allocs)):
        seg_start = pos
        seg_end = end if i == len(parts) - 1 else pos + alloc
        if seg_start >= end and result:
            # All time consumed — merge remaining text into last cue.
            result[-1]["text"] += " " + part_text
        else:
            result.append({"start": seg_start, "end": seg_end, "text": part_text})
        pos = seg_end

    return result if result else [{"start": start, "end": end, "text": text}]


def _split_cue_with_words(words, cue_start, cue_end):
    """Split a cue that has word-level timing into properly sized sub-cues.

    Uses actual word timestamps for splitting, so every resulting sub-cue
    retains accurate per-word timing data.  Display text for each sub-cue
    is built from the words' ``prefix`` annotations (set by
    ``_annotate_words_with_segment_text``), preserving punctuation even
    when a cue is split at an arbitrary word boundary.
    """
    result = []
    group_words = []
    group_text_len = 0
    group_start = None

    for w in words:
        w_start = w.get("startMs", cue_start)
        w_end = w.get("endMs", cue_end)
        w_text = w.get("text", "").strip()
        if not w_text:
            continue

        if group_start is None:
            group_start = w_start

        should_split = False
        if group_words:
            prefix_len = len(w.get("prefix", " "))
            new_len = group_text_len + prefix_len + len(w_text)
            duration = w_end - group_start
            gap = w_start - group_words[-1].get("endMs", w_start)
            should_split = (
                new_len > MAX_CUE_TEXT_CHARS
                or duration > MAX_CUE_DURATION_MS
                or gap > 400
            )

        if should_split and group_words:
            last_end = group_words[-1].get("endMs", cue_end)
            result.append(
                {
                    "start": int(round(group_start)),
                    "end": int(round(last_end)),
                    "text": _text_from_annotated_words(group_words),
                    "words": list(group_words),
                }
            )
            group_words = []
            group_text_len = 0
            group_start = w_start

        group_words.append(w)
        if group_text_len == 0:
            group_text_len = len(w_text)
        else:
            group_text_len += len(w.get("prefix", " ")) + len(w_text)

    if group_words:
        last_end = group_words[-1].get("endMs", cue_end)
        result.append(
            {
                "start": int(round(group_start)),
                "end": int(round(last_end)),
                "text": _text_from_annotated_words(group_words),
                "words": list(group_words),
            }
        )

    return result if result else [{"start": cue_start, "end": cue_end, "text": ""}]


def _word_set(text):
    """Extract a set of comparable tokens for overlap detection.

    For text with whitespace separators (Latin, etc.) this returns
    whitespace-split words.  For CJK text (no internal whitespace) it
    returns individual characters so that overlap detection works for
    Chinese, Japanese, and Korean.
    """
    cleaned = re.sub(r"[^\w\s]", "", text.lower())
    tokens = cleaned.split()
    if len(tokens) <= 1 and len(cleaned) > 1:
        return set(cleaned)
    return set(tokens)


def _word_overlap_ratio(text_a, text_b):
    """Fraction of the smaller word-set shared with the other.

    Used to detect near-duplicate cues produced when overlapping audio
    chunks transcribe the same speech.  Returns 0.0–1.0.
    """
    words_a = _word_set(text_a)
    words_b = _word_set(text_b)
    if not words_a or not words_b:
        return 0.0
    smaller = min(len(words_a), len(words_b))
    return len(words_a & words_b) / smaller


def _normalize_cues(cues):
    """Post-process cues for readability and non-overlapping display.

    Pipeline:
      1. Split oversized cues (text > 84 chars or duration > 7 s).
      2. Sort by start time.
      3. Deduplicate near-identical overlapping cues that arise from
         transcribing overlapping audio chunks (word-overlap similarity).
      4. Resolve remaining timing overlaps — prefer trimming the previous
         cue's end so the current cue keeps its audio-sync start time.
    """
    if not cues:
        return []

    # 1. Expand cues that exceed limits.
    expanded = []
    for cue in cues:
        expanded.extend(_split_cue(cue))

    if not expanded:
        return []

    # 2. Sort by timeline.
    expanded.sort(key=lambda c: (c["start"], c["end"]))

    # 3 & 4. Deduplicate and resolve overlaps in one pass.
    normalized = []
    for cue in expanded:
        text = " ".join((cue.get("text") or "").split())
        if not text:
            continue

        start = int(cue["start"])
        end = int(cue["end"])
        if end <= start:
            end = start + MIN_CUE_DURATION_MS

        if normalized:
            prev = normalized[-1]

            if start < prev["end"]:
                # Overlapping cues — check if near-duplicate.
                ratio = _word_overlap_ratio(text, prev["text"])
                if ratio >= DUPLICATE_WORD_OVERLAP_THRESHOLD:
                    # Chunk-overlap artifact: keep the more complete version.
                    if len(text) > len(prev["text"]):
                        prev["text"] = text
                        prev["end"] = max(prev["end"], end)
                        if "words" in cue and cue["words"]:
                            prev["words"] = cue["words"]
                    elif not prev.get("words") and cue.get("words"):
                        prev["words"] = cue["words"]
                    continue

                # Different content overlapping: trim prev's end so curr
                # keeps its original start (better audio synchronisation).
                desired = start - MIN_GAP_MS
                if desired > prev["start"]:
                    prev["end"] = desired
                else:
                    # prev would shrink to nothing — shift curr instead.
                    start = prev["end"] + MIN_GAP_MS
                    if end <= start:
                        end = start + MIN_CUE_DURATION_MS

        entry = {"start": start, "end": end, "text": text}
        if "words" in cue and cue["words"]:
            entry["words"] = cue["words"]
        normalized.append(entry)

    return normalized


def _probe_bitrate_bps(audio_path):
    """Return source bitrate in bps from ffprobe, or None if unavailable."""
    ffprobe_bin = _resolve_binary("ffprobe")
    if not ffprobe_bin:
        return None

    try:
        res = subprocess.run(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-show_entries",
                "stream=bit_rate:format=bit_rate",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                audio_path,
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None

    if res.returncode != 0:
        return None

    for line in res.stdout.splitlines():
        line = line.strip()
        if line.isdigit() and int(line) > 0:
            return int(line)
    return None


def _probe_duration_seconds(audio_path):
    """Return audio duration in seconds from ffprobe, or None if unavailable."""
    ffprobe_bin = _resolve_binary("ffprobe")
    if not ffprobe_bin:
        return None

    try:
        res = subprocess.run(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                audio_path,
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None

    if res.returncode != 0:
        return None

    try:
        return float(res.stdout.strip())
    except (TypeError, ValueError):
        return None


def _derive_chunk_length_seconds(audio_path, file_size_bytes, max_upload_bytes=None):
    """Compute chunk length with a data-driven estimate.

    Primary path: use actual file size and duration to estimate average bytes/s,
    then target the largest chunk duration that stays under upload headroom.
    Fallback: use target bitrate if duration probing fails.
    """
    if max_upload_bytes is None:
        max_upload_bytes = MAX_SINGLE_UPLOAD_BYTES
    target_bytes = max_upload_bytes * CHUNK_UPLOAD_HEADROOM_RATIO
    duration_s = _probe_duration_seconds(audio_path)

    if duration_s and duration_s > 0 and file_size_bytes > 0:
        avg_bytes_per_second = file_size_bytes / duration_s
        if avg_bytes_per_second > 0:
            seconds = int(target_bytes / avg_bytes_per_second)
            return max(MIN_CHUNK_LENGTH_SECONDS, seconds)

    if TARGET_BITRATE_BPS <= 0:
        return MIN_CHUNK_LENGTH_SECONDS

    seconds = int((target_bytes * 8) / TARGET_BITRATE_BPS)
    return max(MIN_CHUNK_LENGTH_SECONDS, seconds)


def _split_into_chunks(audio_path, chunk_length_s, overlap_s, output_dir):
    """Split audio into overlapping chunks and return chunk metadata.

    Returns list of dicts:
      {path, start_s, end_s, keep_from_s, keep_to_s}
    """
    duration = _probe_duration_seconds(audio_path)
    if not duration or duration <= 0:
        return []

    base, ext = os.path.splitext(os.path.basename(audio_path))
    step = max(1.0, float(chunk_length_s) - float(overlap_s))
    chunks = []
    start = 0.0
    idx = 0

    ffmpeg_bin = _resolve_binary("ffmpeg")
    if not ffmpeg_bin:
        return []

    while start < duration:
        end = min(start + float(chunk_length_s), duration)
        chunk_path = os.path.join(output_dir, f"{base}.chunk{idx:04d}{ext}")

        try:
            subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-ss",
                    str(start),
                    "-i",
                    audio_path,
                    "-t",
                    str(max(0.01, end - start)),
                    "-map",
                    "0:a",
                    "-c:a",
                    "copy",
                    chunk_path,
                ],
                capture_output=True,
                timeout=120,
            )
        except (subprocess.TimeoutExpired, OSError):
            return []

        if not os.path.exists(chunk_path) or os.path.getsize(chunk_path) == 0:
            return []

        keep_from = start if idx == 0 else start + (float(overlap_s) / 2.0)
        keep_to = end
        chunks.append(
            {
                "path": chunk_path,
                "start_s": start,
                "end_s": end,
                "keep_from_s": keep_from,
                "keep_to_s": keep_to,
            }
        )
        start += step
        idx += 1

    # Trim trailing overlap for all but final chunk to reduce duplicated text.
    for i in range(len(chunks) - 1):
        chunks[i]["keep_to_s"] = max(
            chunks[i]["keep_from_s"], chunks[i]["end_s"] - (float(overlap_s) / 2.0)
        )

    return chunks


def _post_transcription(upload_path, url, headers, params, mime, max_attempts):
    """Upload one file to the transcription endpoint with retry logic."""
    last_error = None
    for attempt in range(1, max_attempts + 1):
        try:
            with open(upload_path, "rb") as f:
                files = {"file": (os.path.basename(upload_path), f, mime)}
                with httpx.Client(timeout=300.0) as client:
                    resp = client.post(
                        url,
                        headers=headers,
                        files=files,
                        data=params,
                    )
        except (httpx.TransportError, httpx.TimeoutException) as e:
            last_error = f"attempt {attempt}: {e}"
            print(f"  {last_error}", file=sys.stderr)
            if attempt < max_attempts:
                time.sleep(2)
            continue

        if resp.status_code >= 500:
            last_error = (
                f"attempt {attempt}: HTTP {resp.status_code}: {resp.text[:200]}"
            )
            print(f"  {last_error}", file=sys.stderr)
            if attempt < max_attempts:
                time.sleep(2)
            continue

        if resp.status_code != 200:
            raise RuntimeError(f"Whisper API {resp.status_code}: {resp.text}")

        result = resp.json()
        print(f"  API response: {result}", file=sys.stderr)
        return result

    raise RuntimeError(
        f"Whisper API upload failed after {max_attempts} attempts: {last_error}"
    )


def _merge_chunk_results(chunk_results):
    """Merge chunk transcription results while trimming overlap windows."""
    merged_segments = []
    merged_words = []
    merged_text_parts = []

    has_segments = any(
        isinstance(r["result"].get("segments"), list) and r["result"].get("segments")
        for r in chunk_results
    )
    has_words = any(
        isinstance(r["result"].get("words"), list) and r["result"].get("words")
        for r in chunk_results
    )

    for item in chunk_results:
        result = item["result"]
        start_s = item["start_s"]
        keep_from_s = item["keep_from_s"]
        keep_to_s = item["keep_to_s"]

        if has_segments:
            for seg in result.get("segments") or []:
                seg_start = float(seg.get("start", 0)) + start_s
                seg_end = float(seg.get("end", 0)) + start_s
                if seg_end <= keep_from_s or seg_start >= keep_to_s:
                    continue
                merged_segments.append(
                    {
                        "start": seg_start,
                        "end": seg_end,
                        "text": (seg.get("text") or "").strip(),
                    }
                )

        if has_words:
            for word in result.get("words") or []:
                w_start = float(word.get("start", 0)) + start_s
                w_end = float(word.get("end", 0)) + start_s
                if w_end <= keep_from_s or w_start >= keep_to_s:
                    continue
                merged_words.append(
                    {
                        "word": word.get("word", ""),
                        "start": w_start,
                        "end": w_end,
                    }
                )

        if not has_segments and not has_words:
            txt = (result.get("text") or "").strip()
            if txt:
                merged_text_parts.append(txt)

    merged = {"text": "", "segments": []}
    if has_segments:
        merged_segments.sort(key=lambda x: x["start"])
        merged["segments"] = merged_segments
        merged["text"] = " ".join(
            s["text"] for s in merged_segments if s["text"]
        ).strip()
    else:
        merged["segments"] = []

    if has_words:
        merged_words.sort(key=lambda x: x["start"])
        merged_words, _ = _strip_hallucinated_words(merged_words)
        merged["words"] = merged_words

    if not merged["text"]:
        merged["text"] = " ".join(merged_text_parts).strip()

    return merged


def _transcribe_one_chunk(
    chunk_index,
    total,
    chunk,
    url,
    headers,
    params,
    mime,
    max_attempts,
    on_progress=None,
):
    """Transcribe a single chunk and return merge-ready metadata."""
    print(f"  Transcribing chunk {chunk_index}/{total}", file=sys.stderr)
    result = _post_transcription(
        chunk["path"],
        url,
        headers,
        params,
        mime,
        max_attempts,
    )
    if on_progress:
        on_progress(
            "transcribe_raw",
            f"Raw API response chunk {chunk_index}/{total}",
            raw=result,
        )
    return {
        "chunk_index": chunk_index,
        "result": result,
        "start_s": chunk["start_s"],
        "keep_from_s": chunk["keep_from_s"],
        "keep_to_s": chunk["keep_to_s"],
    }


def compress_audio(audio_path, on_progress=None):
    """Re-encode to normalized sample-rate/channels in Ogg/Opus.

    Uses a fixed target bitrate for consistent upload sizing and chunking math.
    Returns original path only when conversion is not possible.
    """
    if on_progress is None:
        on_progress = _noop_progress
    ffmpeg_bin = _resolve_binary("ffmpeg")
    if not ffmpeg_bin:
        return audio_path

    file_size = os.path.getsize(audio_path)
    orig_mb = file_size / 1024 / 1024
    base, ext = os.path.splitext(audio_path)
    compressed = base + ".compressed" + TARGET_OUTPUT_EXT

    on_progress(
        "compress",
        f"Compressing {orig_mb:.1f} MB {ext} → Opus...",
    )

    try:
        cmd = [
            ffmpeg_bin,
            "-y",
            "-i",
            audio_path,
            "-ar",
            str(TARGET_SAMPLE_RATE_HZ),
            "-ac",
            str(TARGET_CHANNELS),
            "-map",
            "0:a",
            "-c:a",
            TARGET_OUTPUT_CODEC,
            "-b:a",
            str(TARGET_BITRATE_BPS),
        ]
        cmd.append(compressed)

        subprocess.run(
            cmd,
            capture_output=True,
            timeout=120,
        )

        if os.path.exists(compressed) and os.path.getsize(compressed) > 0:
            new_size = os.path.getsize(compressed)
            new_mb = new_size / 1024 / 1024
            on_progress(
                "compress",
                f"Compressed {orig_mb:.1f} MB → {new_mb:.1f} MB Opus",
            )
            return compressed
    except (subprocess.TimeoutExpired, OSError):
        pass

    on_progress("compress", "ffmpeg unavailable, using original audio")
    return audio_path


def transcribe(
    audio_path,
    api_key,
    base_url="https://api.openai.com/v1",
    model="whisper-1",
    max_attempts=DEFAULT_MAX_API_ATTEMPTS,
    language=None,
    prompt=None,
    parallel_uploads=None,
    mb_per_req=None,
    on_progress=None,
):
    """Send audio file to a Whisper-compatible API (OpenAI, Groq, etc.).

    Returns the raw JSON response dict from the API.
    """
    if on_progress is None:
        on_progress = _noop_progress

    url = f"{base_url}/audio/transcriptions"

    # Resolve configurable upload size limit.
    if mb_per_req is not None:
        try:
            mb_per_req = max(1, min(25, int(mb_per_req)))
        except (TypeError, ValueError):
            mb_per_req = MAX_SINGLE_UPLOAD_MEGABYTES
    else:
        mb_per_req = MAX_SINGLE_UPLOAD_MEGABYTES

    max_upload_bytes = mb_per_req * 1024 * 1024

    # Normalize the full file first, then chunk only if still over size limit.
    upload_path = compress_audio(audio_path, on_progress=on_progress)

    file_size = os.path.getsize(upload_path)
    ext = os.path.splitext(upload_path)[1].lower()
    file_mb = file_size / 1024 / 1024
    mime = MIME_TYPES.get(ext, "application/octet-stream")
    params = build_transcription_params(model, language, prompt)
    headers = {"Authorization": f"Bearer {api_key}"}

    if parallel_uploads is None:
        parallel_uploads = CHUNK_MAX_PARALLEL_UPLOADS
    try:
        parallel_uploads = int(parallel_uploads)
    except (TypeError, ValueError):
        parallel_uploads = CHUNK_MAX_PARALLEL_UPLOADS
    parallel_uploads = max(1, min(16, parallel_uploads))

    if file_size <= max_upload_bytes:
        on_progress(
            "transcribe",
            f"Uploading {file_mb:.1f} MB {ext} to {model}...",
        )
        result = _post_transcription(
            upload_path, url, headers, params, mime, max_attempts
        )
        on_progress("transcribe_raw", "Raw API response", raw=result)
        on_progress("transcribe", "Transcription complete")
        return result

    chunk_length_s = _derive_chunk_length_seconds(
        upload_path, file_size, max_upload_bytes
    )
    on_progress(
        "transcribe",
        f"Splitting {file_mb:.1f} MB into ~{chunk_length_s}s chunks...",
    )

    with tempfile.TemporaryDirectory(prefix="substrata_chunks_") as chunk_dir:
        chunks = _split_into_chunks(
            upload_path,
            chunk_length_s,
            CHUNK_OVERLAP_SECONDS,
            chunk_dir,
        )
        if not chunks:
            raise RuntimeError("Failed to split audio into chunks")

        total = len(chunks)
        for idx, chunk in enumerate(chunks, start=1):
            chunk_size = os.path.getsize(chunk["path"])
            if chunk_size > max_upload_bytes:
                raise RuntimeError(
                    f"Chunk {idx}/{total} is too large ({chunk_size / 1024 / 1024:.1f} MB)"
                )

        workers = max(1, min(parallel_uploads, total))
        on_progress(
            "transcribe",
            f"Uploading {total} chunks to {model} (parallel={workers})...",
        )

        chunk_results = []
        completed = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [
                executor.submit(
                    _transcribe_one_chunk,
                    idx,
                    total,
                    chunk,
                    url,
                    headers,
                    params,
                    mime,
                    max_attempts,
                    on_progress,
                )
                for idx, chunk in enumerate(chunks, start=1)
            ]

            for future in concurrent.futures.as_completed(futures):
                chunk_results.append(future.result())
                completed += 1
                pct = round(100 * completed / total)
                on_progress(
                    "transcribe",
                    f"Transcribing... {completed}/{total} chunks ({pct}%)",
                    percent=pct,
                )

        # Preserve timeline order for overlap trimming/merge logic.
        chunk_results.sort(key=lambda x: x["chunk_index"])
        on_progress("transcribe", "Transcription complete")

        return _merge_chunk_results(chunk_results)
