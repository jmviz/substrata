"""YouTube audio download via system-installed yt-dlp CLI."""

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading

# We need a lock-free way to send progress while stdout is used for
# native-messaging frames.  _real_stdout is captured before any redirect.
_real_stdout = None


def _send_on_real_stdout(obj):
    """Send a native-messaging frame on the real stdout."""
    if _real_stdout is None:
        return
    encoded = json.dumps(obj).encode("utf-8")
    _real_stdout.buffer.write(struct.pack("<I", len(encoded)))
    _real_stdout.buffer.write(encoded)
    _real_stdout.buffer.flush()


_PROGRESS_RE = re.compile(
    r"\[download\]\s+([\d.]+)%\s+of\s+\S+" r"(?:\s+at\s+(\S+))?",
)


def _resolve_yt_dlp_executable():
    """Resolve yt-dlp executable path in constrained native-host environments.

    Firefox/Chrome-launched native hosts can run with a minimal PATH, especially
    on macOS. We try PATH first, then common install locations.
    """

    def is_runnable(path):
        if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
            return False
        try:
            probe = subprocess.run(
                [path, "--version"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
            return probe.returncode == 0
        except (subprocess.TimeoutExpired, OSError):
            return False

    # Allow explicit override for debugging/deployments.
    override = os.environ.get("YT_DLP_PATH")
    if override and is_runnable(override):
        return override

    # Prefer venv-local link created by install.sh.
    venv_bin = os.path.dirname(sys.executable)
    venv_yt_dlp = os.path.join(venv_bin, "yt-dlp")
    if is_runnable(venv_yt_dlp):
        return venv_yt_dlp

    # Prefer common macOS install paths before generic PATH lookups to avoid
    # shell-specific shims that can break in native-host environments.
    preferred_candidates = [
        "/opt/homebrew/bin/yt-dlp",  # Apple Silicon Homebrew
        "/usr/local/bin/yt-dlp",  # Intel Homebrew / manual install
    ]
    for path in preferred_candidates:
        if is_runnable(path):
            return path

    found = shutil.which("yt-dlp")
    if is_runnable(found):
        return found

    candidates = [
        "/usr/bin/yt-dlp",
    ]
    for path in candidates:
        if is_runnable(path):
            return path

    raise RuntimeError(
        "yt-dlp executable not found. Install yt-dlp and ensure it is in PATH, "
        "or set YT_DLP_PATH to its absolute path (e.g. /opt/homebrew/bin/yt-dlp)."
    )


def _stream_progress(pipe):
    """Read yt-dlp stderr line-by-line and relay download progress."""
    for raw in pipe:
        line = raw.decode("utf-8", errors="replace").strip()
        m = _PROGRESS_RE.search(line)
        if m:
            pct = float(m.group(1))
            speed = m.group(2) or "..."
            _send_on_real_stdout(
                {
                    "type": "progress",
                    "stage": "download",
                    "percent": round(pct, 1),
                    "speed": speed,
                }
            )


def download_audio(video_id, tmp_dir):
    """Download cheapest audio-only stream via yt-dlp CLI."""
    global _real_stdout
    _real_stdout = sys.stdout
    yt_dlp_bin = _resolve_yt_dlp_executable()

    outtmpl = os.path.join(tmp_dir, "%(id)s.%(ext)s")
    url = f"https://www.youtube.com/watch?v={video_id}"

    cmd = [
        yt_dlp_bin,
        "--format",
        "worstaudio",
        "--output",
        outtmpl,
        "--no-playlist",
        "--no-warnings",
        "--newline",  # one progress line per update (no \r)
        "--print",
        "after_move:filepath",  # print final path to stdout
        url,
    ]

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except FileNotFoundError as e:
        raise RuntimeError(
            f"Failed to launch yt-dlp at '{yt_dlp_bin}'. Verify install path, "
            "its shebang interpreter, or set YT_DLP_PATH to a working binary."
        ) from e

    # Stream progress from stderr in a background thread
    progress_thread = threading.Thread(
        target=_stream_progress, args=(proc.stderr,), daemon=True
    )
    progress_thread.start()

    stdout_data, _ = proc.communicate()
    progress_thread.join(timeout=5)

    if proc.returncode != 0:
        raise RuntimeError(f"yt-dlp exited with code {proc.returncode}")

    filepath = stdout_data.decode("utf-8").strip().splitlines()[-1]

    if not os.path.isfile(filepath):
        raise RuntimeError(f"yt-dlp did not produce expected file: {filepath}")

    _send_on_real_stdout(
        {
            "type": "progress",
            "stage": "download",
            "percent": 100,
            "message": "Download complete",
        }
    )

    return filepath
