"""Background TTS player supporting AivisSpeech, VOICEVOX, SHAREVOX, COEIROINK, Style-Bert-VITS2, and edge-tts on Windows."""

import array
import asyncio
import ctypes
import io
import json
import os
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import wave
from pathlib import Path

TTS_DIR = Path.home() / ".claude" / "tts"
CONFIG_PATH = TTS_DIR / "config.json"
PID_PATH = TTS_DIR / "current.pid"
LOG_PATH = TTS_DIR / "tts.log"


def log(msg: str) -> None:
    try:
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(f"[speak] {msg}\n")
    except Exception:
        pass


def load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def apply_pronunciation_dict(text: str, pron_dict: dict) -> str:
    if not isinstance(pron_dict, dict) or not pron_dict:
        return text
    # Sort longest keys first so overlapping terms replace accurately
    items = sorted(
        ((str(k), str(v)) for k, v in pron_dict.items() if str(k).strip()),
        key=lambda kv: len(kv[0]),
        reverse=True,
    )
    for src, dst in items:
        escaped = re.escape(src)
        if src.isascii() and src[0].isalnum() and src[-1].isalnum():
            pattern = re.compile(rf"(?<![A-Za-z0-9_]){escaped}(?![A-Za-z0-9_])", re.IGNORECASE)
            text = pattern.sub(lambda _: dst, text)
        else:
            text = text.replace(src, dst)
    return text


def _is_tts_process(pid: int) -> bool:
    """Guard against PID reuse: only stop a process that looks like Python."""
    if sys.platform == "win32":
        try:
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            try:
                buf = ctypes.create_unicode_buffer(32768)
                size = ctypes.c_ulong(len(buf))
                ok = ctypes.windll.kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size))
                if not ok:
                    return False
                name = os.path.basename(buf.value).lower()
                return name.startswith("python")
            finally:
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return b"python" in f.read().lower()
    except Exception:
        return True


def stop_previous_instance() -> None:
    if not PID_PATH.is_file():
        return
    try:
        old_pid = int(PID_PATH.read_text(encoding="utf-8").strip())
    except Exception:
        return

    if old_pid <= 0 or old_pid == os.getpid():
        return

    if not _is_tts_process(old_pid):
        return

    if sys.platform == "win32":
        try:
            PROCESS_TERMINATE = 0x0001
            handle = ctypes.windll.kernel32.OpenProcess(PROCESS_TERMINATE, False, old_pid)
            if handle:
                ctypes.windll.kernel32.TerminateProcess(handle, 0)
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            pass
    else:
        try:
            os.kill(old_pid, 15)
        except Exception:
            pass


def write_pid() -> None:
    try:
        TTS_DIR.mkdir(parents=True, exist_ok=True)
        PID_PATH.write_text(str(os.getpid()), encoding="utf-8")
    except Exception:
        pass


def clear_pid() -> None:
    try:
        if PID_PATH.is_file() and PID_PATH.read_text(encoding="utf-8").strip() == str(os.getpid()):
            PID_PATH.unlink(missing_ok=True)
    except Exception:
        pass


def scale_wav_volume(wav_bytes: bytes, volume: float) -> bytes:
    if abs(volume - 1.0) < 0.01:
        return wav_bytes
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            params = wf.getparams()
            if params.sampwidth != 2:
                return wav_bytes
            frames = wf.readframes(params.nframes)
        samples = array.array("h")
        samples.frombytes(frames)
        for i in range(len(samples)):
            val = int(samples[i] * volume)
            if val > 32767:
                val = 32767
            elif val < -32768:
                val = -32768
            samples[i] = val
        out = io.BytesIO()
        with wave.open(out, "wb") as wf_out:
            wf_out.setparams(params)
            wf_out.writeframes(samples.tobytes())
        return out.getvalue()
    except Exception:
        return wav_bytes


def play_wav_bytes(wav_bytes: bytes) -> None:
    import winsound

    winsound.PlaySound(wav_bytes, winsound.SND_MEMORY)


def play_mp3_file(mp3_path: str) -> None:
    winmm = ctypes.windll.winmm
    buf = ctypes.create_unicode_buffer(256)

    def mci(cmd: str) -> int:
        return winmm.mciSendStringW(cmd, buf, len(buf), 0)

    alias = f"claude_tts_{os.getpid()}"
    err = mci(f'open "{mp3_path}" type mpegvideo alias {alias}')
    if err != 0:
        raise RuntimeError(f"MCI open failed with code {err}")
    try:
        err = mci(f"play {alias} wait")
        if err != 0:
            raise RuntimeError(f"MCI play failed with code {err}")
    finally:
        mci(f"close {alias}")


def _resolve_voicevox_speaker(base_url: str, configured_speaker) -> int:
    if configured_speaker is not None:
        return int(configured_speaker)
    req = urllib.request.Request(f"{base_url}/speakers", method="GET")
    with urllib.request.urlopen(req, timeout=3.0) as resp:
        speakers = json.loads(resp.read().decode("utf-8"))
    for sp in speakers:
        styles = sp.get("styles") or []
        if styles:
            return int(styles[0]["id"])
    raise RuntimeError("No speakers available")


def speak_voicevox_compat(text: str, cfg: dict, engine_name: str, volume: float) -> bool:
    """Supports AivisSpeech, VOICEVOX, and SHAREVOX."""
    if not cfg.get("enabled", True):
        return False
    base_url = cfg.get("url", "").rstrip("/")
    if not base_url:
        return False

    try:
        speaker = _resolve_voicevox_speaker(base_url, cfg.get("speaker"))
    except Exception:
        return False

    def _request_audio_query(spk: int) -> dict:
        qs = urllib.parse.urlencode({"text": text, "speaker": spk})
        req = urllib.request.Request(f"{base_url}/audio_query?{qs}", method="POST")
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            return json.loads(resp.read().decode("utf-8"))

    try:
        try:
            query = _request_audio_query(speaker)
        except urllib.error.HTTPError as e:
            if e.code in (404, 422) and cfg.get("speaker") is not None:
                speaker = _resolve_voicevox_speaker(base_url, None)
                query = _request_audio_query(speaker)
            else:
                raise

        speed_scale = cfg.get("speed_scale")
        if speed_scale is not None:
            query["speedScale"] = float(speed_scale)
        query["volumeScale"] = float(volume)

        qs = urllib.parse.urlencode({"speaker": speaker})
        body = json.dumps(query).encode("utf-8")
        req = urllib.request.Request(
            f"{base_url}/synthesis?{qs}",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            wav_bytes = resp.read()

        play_wav_bytes(wav_bytes)
        return True
    except urllib.error.URLError:
        return False
    except Exception as exc:
        log(f"{engine_name} failed: {exc!r}")
        return False


def _resolve_coeiroink_speaker(base_url: str, configured_uuid, configured_style_id):
    if configured_uuid:
        return str(configured_uuid), int(configured_style_id or 0)
    req = urllib.request.Request(f"{base_url}/v1/speakers", method="GET")
    with urllib.request.urlopen(req, timeout=3.0) as resp:
        speakers = json.loads(resp.read().decode("utf-8"))
    for sp in speakers:
        uuid = sp.get("speakerUuid")
        styles = sp.get("styles") or []
        if uuid and styles:
            return str(uuid), int(styles[0].get("styleId", 0))
    raise RuntimeError("No COEIROINK speakers available")


def speak_coeiroink(text: str, cfg: dict, volume: float) -> bool:
    """Supports COEIROINK v2 (/v1/speakers, /v1/predict)."""
    if not cfg.get("enabled", True):
        return False
    base_url = cfg.get("url", "").rstrip("/")
    if not base_url:
        return False

    try:
        speaker_uuid, style_id = _resolve_coeiroink_speaker(
            base_url, cfg.get("speaker_uuid"), cfg.get("style_id")
        )
    except Exception:
        return False

    payload = {
        "speakerUuid": speaker_uuid,
        "styleId": style_id,
        "text": text,
        "speedScale": float(cfg.get("speed_scale", 1.1)),
        "volumeScale": float(volume),
        "pitchScale": 0.0,
        "intonationScale": 1.0,
        "prePhonemeLength": 0.1,
        "postPhonemeLength": 0.1,
        "outputSamplingRate": 24000,
    }
    try:
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{base_url}/v1/predict",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=20.0) as resp:
            wav_bytes = resp.read()
        play_wav_bytes(wav_bytes)
        return True
    except urllib.error.URLError:
        return False
    except Exception as exc:
        log(f"coeiroink failed: {exc!r}")
        return False


def speak_style_bert_vits2(text: str, cfg: dict, volume: float) -> bool:
    """Supports Style-Bert-VITS2 FastAPI server (/voice)."""
    if not cfg.get("enabled", True):
        return False
    base_url = cfg.get("url", "").rstrip("/")
    if not base_url:
        return False

    speed_scale = float(cfg.get("speed_scale", 1.0))
    length = round(1.0 / max(0.5, min(2.0, speed_scale)), 3)

    params = {
        "text": text,
        "encoding": "utf-8",
        "model_id": int(cfg.get("model_id", 0)),
        "speaker_id": int(cfg.get("speaker_id", 0)),
        "style": str(cfg.get("style") or "Neutral"),
        "style_weight": 1.0,
        "length": length,
        "language": "JP",
    }
    try:
        qs = urllib.parse.urlencode(params)
        req = urllib.request.Request(f"{base_url}/voice?{qs}", method="GET")
        with urllib.request.urlopen(req, timeout=20.0) as resp:
            wav_bytes = resp.read()
        wav_bytes = scale_wav_volume(wav_bytes, volume)
        play_wav_bytes(wav_bytes)
        return True
    except urllib.error.URLError:
        return False
    except Exception as exc:
        log(f"style_bert_vits2 failed: {exc!r}")
        return False


def speak_edge_tts(text: str, cfg: dict, volume: float) -> bool:
    if not cfg.get("enabled", True):
        return False
    try:
        import edge_tts
    except ImportError:
        log("edge-tts is not installed")
        return False

    voice = cfg.get("voice", "ja-JP-NanamiNeural")
    rate = cfg.get("rate", "+10%")
    vol_pct = max(-100, min(100, round((volume - 1.0) * 100)))
    vol_str = f"{vol_pct:+d}%"

    fd, tmp_mp3 = tempfile.mkstemp(prefix="claude_tts_", suffix=".mp3")
    os.close(fd)
    try:
        async def _generate() -> None:
            comm = edge_tts.Communicate(text, voice=voice, rate=rate, volume=vol_str)
            await comm.save(tmp_mp3)

        asyncio.run(_generate())
        play_mp3_file(tmp_mp3)
        return True
    except Exception as exc:
        log(f"edge-tts failed: {exc!r}")
        return False
    finally:
        try:
            os.unlink(tmp_mp3)
        except Exception:
            pass


def _try_engine(name: str, text: str, config: dict, volume: float) -> bool:
    if name in ("aivisspeech", "voicevox", "sharevox"):
        return speak_voicevox_compat(text, config.get(name, {}), name, volume)
    if name == "coeiroink":
        return speak_coeiroink(text, config.get("coeiroink", {}), volume)
    if name in ("style_bert_vits2", "style-bert-vits2", "sbv2"):
        return speak_style_bert_vits2(text, config.get("style_bert_vits2", {}), volume)
    if name in ("edge-tts", "edge_tts"):
        return speak_edge_tts(text, config.get("edge_tts", {}), volume)
    return False


def main() -> None:
    if len(sys.argv) < 2:
        return

    arg = sys.argv[1]
    if arg == "--stop":
        stop_previous_instance()
        try:
            PID_PATH.unlink(missing_ok=True)
        except Exception:
            pass
        return
    if arg == "-":
        text = sys.stdin.buffer.read().decode("utf-8", errors="replace").strip()
    elif os.path.isfile(arg):
        try:
            text = Path(arg).read_text(encoding="utf-8").strip()
        finally:
            try:
                os.unlink(arg)
            except Exception:
                pass
    else:
        text = arg.strip()

    if not text:
        return

    config = load_config()
    try:
        volume = max(0.0, min(1.5, float(config.get("volume", 1.0))))
    except (TypeError, ValueError):
        volume = 1.0
    if volume <= 0.0:
        return

    text = apply_pronunciation_dict(text, config.get("pronunciation_dict", {}))
    if not text.strip():
        return

    stop_previous_instance()
    write_pid()
    try:
        order = config.get(
            "engine_order",
            ["aivisspeech", "voicevox", "sharevox", "coeiroink", "style_bert_vits2", "edge-tts"],
        )
        for engine in order:
            name = str(engine).lower().strip()
            try:
                if _try_engine(name, text, config, volume):
                    return
            except Exception as exc:
                log(f"{name} failed unexpectedly: {exc!r}")
    finally:
        clear_pid()


if __name__ == "__main__":
    main()
