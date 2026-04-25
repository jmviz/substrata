#!/usr/bin/env python3
"""Native messaging host for substrata browser extension.

Receives JSON messages from the extension via stdin, uses yt-dlp (system CLI) to
download the cheapest YouTube audio, sends it to a Whisper-compatible API for
transcription, and returns timestamped cues via stdout.

Protocol: Native messaging (length-prefixed JSON on stdin/stdout, same for Firefox and Chrome).
"""

import json
import os
import struct
import sys
import tempfile

from .download import download_audio
from .translate import translate
from .whisper import parse_cues, transcribe


def read_message():
    raw_length = sys.stdin.buffer.read(4)
    if len(raw_length) < 4:
        return None
    length = struct.unpack("<I", raw_length)[0]
    data = sys.stdin.buffer.read(length)
    return json.loads(data)


def send_message(obj):
    encoded = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_transcribe(msg):
    video_id = msg.get("videoId")
    whisper_config = msg.get("whisperConfig")

    if not video_id:
        return {"error": "Missing videoId"}
    if not whisper_config or not whisper_config.get("apiKey"):
        return {"error": "Missing whisperConfig or apiKey"}

    api_key = whisper_config["apiKey"]
    base_url = whisper_config.get("baseUrl", "https://api.openai.com/v1")
    model = whisper_config.get("model", "whisper-1")
    language = whisper_config.get("language")
    prompt = whisper_config.get("prompt")
    max_parallel = whisper_config.get("maxParallel")
    try:
        max_parallel = int(max_parallel) if max_parallel is not None else None
    except (TypeError, ValueError):
        max_parallel = None

    mb_per_req = whisper_config.get("mbPerReq")
    try:
        mb_per_req = int(mb_per_req) if mb_per_req is not None else None
    except (TypeError, ValueError):
        mb_per_req = None

    try:
        with tempfile.TemporaryDirectory(prefix="substrata_") as tmp_dir:
            send_message(
                {
                    "type": "progress",
                    "stage": "download",
                    "message": "Starting download...",
                }
            )
            audio_path = download_audio(video_id, tmp_dir)

            def on_progress(stage, message, percent=None, raw=None):
                msg = {
                    "type": "progress",
                    "stage": stage,
                    "message": message,
                }
                if percent is not None:
                    msg["percent"] = percent
                if raw is not None:
                    msg["raw"] = raw
                send_message(msg)

            result = transcribe(
                audio_path,
                api_key,
                base_url,
                model,
                language=language,
                prompt=prompt,
                parallel_uploads=max_parallel,
                mb_per_req=mb_per_req,
                on_progress=on_progress,
            )

            # Log full raw transcription result
            print(
                f"[substrata] Raw transcription result: {result}",
                file=sys.stderr,
            )

            cues = parse_cues(result)

            print(
                f"[substrata] Parsed cues: {cues}",
                file=sys.stderr,
            )

            return {"cues": cues}

    except Exception as e:
        return {"error": str(e)}


def handle_translate(msg):
    cues = msg.get("cues")
    system_prompt = msg.get("systemPrompt")
    translate_config = msg.get("translateConfig")

    if not cues:
        return {"error": "Missing cues"}
    if not system_prompt:
        return {"error": "Missing systemPrompt"}
    if not translate_config or not translate_config.get("apiKey"):
        return {"error": "Missing translateConfig or apiKey"}

    api_key = translate_config["apiKey"]
    base_url = translate_config.get(
        "baseUrl", "https://generativelanguage.googleapis.com/v1beta/openai/"
    )
    model = translate_config.get("model", "gemini-3.1-flash-lite-preview")

    try:

        def on_progress(stage, message):
            send_message(
                {
                    "type": "progress",
                    "stage": stage,
                    "message": message,
                }
            )

        new_cues = translate(
            cues,
            system_prompt,
            api_key,
            base_url,
            model,
            on_progress=on_progress,
        )
        return {"cues": new_cues}

    except Exception as e:
        return {"error": str(e)}


def main():
    while True:
        msg = read_message()
        if msg is None:
            break

        msg_type = msg.get("type")

        if msg_type == "PING":
            send_message({"status": "PONG"})

        elif msg_type == "TRANSCRIBE_NATIVE":
            result = handle_transcribe(msg)
            send_message(result)

        elif msg_type == "TRANSLATE_NATIVE":
            result = handle_translate(msg)
            send_message(result)

        else:
            send_message({"error": f"Unknown message type: {msg_type}"})


if __name__ == "__main__":
    main()
