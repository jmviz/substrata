"""LLM-based subtitle translation via chat completions API."""

import json
import re
import sys

import httpx


def _log(msg):
    """Write diagnostic info to stderr (visible in native host logs, not sent to extension)."""
    print(f"[substrata translate] {msg}", file=sys.stderr, flush=True)


def _split_and_retry(
    cues, system_prompt, api_key, base_url, model, on_progress, depth, reason
):
    """Split a batch in half and translate each half, merging results."""
    mid = len(cues) // 2
    _log(
        f"Auto-splitting batch: {reason} (depth={depth + 1}, {mid}+{len(cues) - mid} cues)"
    )
    if on_progress:
        on_progress(
            "translate", f"Splitting batch ({len(cues)} → {mid}+{len(cues) - mid})..."
        )
    left = translate(
        cues[:mid],
        system_prompt,
        api_key,
        base_url,
        model,
        on_progress,
        _depth=depth + 1,
    )
    right = translate(
        cues[mid:],
        system_prompt,
        api_key,
        base_url,
        model,
        on_progress,
        _depth=depth + 1,
    )
    return left + right


def translate(
    cues,
    system_prompt,
    api_key,
    base_url,
    model,
    on_progress=None,
    _depth=0,
):
    """Send source cues to an LLM chat completions endpoint and return translated cues.

    Parameters
    ----------
    cues : list[dict]
        Source cues, each with ``startMs``/``endMs`` and ``text``.
    system_prompt : str
        Full system prompt including language/context instructions.
    api_key : str
        Bearer token for the API.
    base_url : str
        Base URL (e.g. ``https://generativelanguage.googleapis.com/v1beta/openai/``).
    model : str
        Model identifier.
    on_progress : callable, optional
        ``(stage, message)`` progress callback.

    Returns
    -------
    list[dict]
        Translated cues with the same ``startMs``/``endMs`` and new ``text``.
    """
    if on_progress is None:
        on_progress = lambda stage, message: None

    # Build numbered input text
    cues_text = "\n".join(f"[{i}] {c['text']}" for i, c in enumerate(cues))

    url = base_url.rstrip("/") + "/chat/completions"

    on_progress("translate", "Waiting for LLM response...")
    _log(f"Requesting translation: {len(cues)} cues, model={model}, url={url}")

    # JSON Schema structured output — guarantees the model returns
    # {"translations": ["line1", "line2", ...]} with no deviation.
    # Supported by OpenAI (gpt-4o+), Gemini, and most compatible APIs.
    response_format = {
        "type": "json_schema",
        "json_schema": {
            "name": "subtitle_translation",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {
                    "translations": {
                        "type": "array",
                        "items": {"type": "string"},
                    }
                },
                "required": ["translations"],
                "additionalProperties": False,
            },
        },
    }

    # Scale timeout with batch size: large batches through rate-limited APIs
    # (e.g. Gemini free tier) can take several minutes.
    timeout_s = max(180, len(cues) // 5)
    _log(f"HTTP timeout set to {timeout_s}s for {len(cues)} cues")

    # Estimate output tokens: ~20 tokens per translated line, with headroom.
    max_tokens = max(4096, len(cues) * 25)

    try:
        with httpx.Client(timeout=timeout_s) as client:
            resp = client.post(
                url,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {api_key}",
                },
                json={
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": cues_text},
                    ],
                    "temperature": 0.3,
                    "max_tokens": max_tokens,
                    "response_format": response_format,
                },
            )
    except httpx.HTTPStatusError as e:
        body = e.response.text[:500] if e.response else "no body"
        _log(f"HTTP {e.response.status_code}: {body}")
        raise RuntimeError(
            f"LLM API returned HTTP {e.response.status_code}: {body}"
        ) from e
    except httpx.TimeoutException as e:
        _log(f"Request timed out after {timeout_s}s")
        raise RuntimeError(f"LLM API request timed out ({timeout_s}s)") from e
    except httpx.RequestError as e:
        _log(f"Request error: {e}")
        raise RuntimeError(f"LLM API request failed: {e}") from e

    if resp.status_code != 200:
        body = resp.text[:500]
        _log(f"HTTP {resp.status_code}: {body}")
        raise RuntimeError(f"LLM API returned HTTP {resp.status_code}: {body}")

    data = resp.json()

    on_progress("translate", "Parsing response...")

    # Check for truncation
    finish_reason = data.get("choices", [{}])[0].get("finish_reason", "unknown")
    if finish_reason == "length":
        _log(f"WARNING: Response truncated (finish_reason=length)")

    content = data["choices"][0]["message"]["content"].strip()
    _log(f"Raw response length: {len(content)} chars, finish_reason={finish_reason}")

    # Parse the JSON response — with json_schema mode, the output is guaranteed
    # to match our schema: {"translations": ["...", ...]}.
    # Fallbacks kept for APIs that silently ignore response_format.
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError:
        # Fallback: strip markdown fences and retry
        cleaned = content.replace("```json", "").replace("```", "").strip()
        m = re.search(r"[\[{][\s\S]*[\]}]", cleaned)
        if m:
            cleaned = m.group(0)
        try:
            parsed = json.loads(cleaned)
        except json.JSONDecodeError as e:
            # If truncated, auto-split and retry with smaller batches
            if finish_reason == "length" and len(cues) > 1 and _depth < 3:
                return _split_and_retry(
                    cues,
                    system_prompt,
                    api_key,
                    base_url,
                    model,
                    on_progress,
                    _depth,
                    reason=f"JSON parse failed on truncated response ({len(cues)} cues)",
                )
            preview = content[:200] + ("..." if len(content) > 200 else "")
            _log(f"JSON parse failed: {e}\nContent preview: {preview}")
            raise RuntimeError(
                f"LLM returned invalid JSON (finish_reason={finish_reason}). "
                f"Preview: {preview}"
            ) from e

    # Extract the translations array
    if isinstance(parsed, dict) and isinstance(parsed.get("translations"), list):
        translated_texts = parsed["translations"]
    elif isinstance(parsed, dict):
        # Fallback: look for any array value
        translated_texts = None
        for key in ("translations", "translated", "result", "results", "output"):
            if key in parsed and isinstance(parsed[key], list):
                translated_texts = parsed[key]
                break
        if translated_texts is None:
            for v in parsed.values():
                if isinstance(v, list):
                    translated_texts = v
                    break
        if translated_texts is None:
            _log(f"No array found in response object. Keys: {list(parsed.keys())}")
            raise RuntimeError(
                f"LLM returned JSON object without a translations array. "
                f"Keys: {list(parsed.keys())}"
            )
    elif isinstance(parsed, list):
        translated_texts = parsed
    else:
        _log(f"Unexpected JSON type: {type(parsed).__name__}")
        raise RuntimeError(
            f"LLM returned unexpected JSON type: {type(parsed).__name__}"
        )

    # Validate count
    if len(translated_texts) != len(cues):
        _log(f"WARNING: Expected {len(cues)} translations, got {len(translated_texts)}")

    if finish_reason == "length" and len(translated_texts) < len(cues):
        # Auto-split and retry if we got significantly fewer translations
        if len(translated_texts) < len(cues) * 0.9 and len(cues) > 1 and _depth < 3:
            return _split_and_retry(
                cues,
                system_prompt,
                api_key,
                base_url,
                model,
                on_progress,
                _depth,
                reason=f"Truncated: got {len(translated_texts)}/{len(cues)} translations",
            )
        _log(
            f"Response was truncated — only {len(translated_texts)}/{len(cues)} lines translated"
        )
        on_progress(
            "translate",
            f"Warning: response truncated, got {len(translated_texts)}/{len(cues)} lines",
        )

    new_cues = []
    for i, c in enumerate(cues):
        new_cues.append(
            {
                "startMs": c["startMs"],
                "endMs": c["endMs"],
                "text": (
                    str(translated_texts[i])
                    if i < len(translated_texts)
                    else "[Truncated]"
                ),
            }
        )

    _log(f"Translation complete: {len(new_cues)} cues, finish_reason={finish_reason}")
    return new_cues
