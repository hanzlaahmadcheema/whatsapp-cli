#!/usr/bin/env python3
"""Offline TinyASR adapter for the existing transcription subprocess protocol.

Uses Python's standard-library ctypes and an explicitly supplied native library.
See docs/tinyasr.md for the required unpacked models and native build.
"""

import argparse
import ctypes as ct
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


MODEL_REPO = "TelegramMessenger/TinyASR"
MODEL_FILES = {
    "en": "en-ru-uk.tzf",
    "ur": "hi-mr-ur.tzf",
    "es": "en-es-it-pt.tzf",
    "de": "fr-de.tzf",
}
DEFAULT_DIR = Path.home() / ".cache/whatsapp-cli/models/tinyasr"
FLOAT_PTR = ct.POINTER(ct.c_float)


def open_library(model_dir):
    name = "tinyasr.dll" if sys.platform == "win32" else (
        "libtinyasr.dylib" if sys.platform == "darwin" else "libtinyasr.so"
    )
    library_path = Path(os.environ.get("WA_TINYASR_LIBRARY", str(model_dir / name))).expanduser()
    if not library_path.is_file():
        raise FileNotFoundError("TinyASR shared library not found; set WA_TINYASR_LIBRARY (see docs/tinyasr.md).")
    lib = ct.CDLL(str(library_path.resolve()))
    # Declare every pointer signature: ctypes otherwise truncates pointers on 64-bit systems.
    signatures = {
        "tinyasr_version": ([], ct.c_uint32),
        "tinyasr_load_file": ([ct.c_char_p, ct.c_char_p, ct.c_char_p, ct.c_size_t], ct.c_void_p),
        "tinyasr_free": ([ct.c_void_p], None),
        "tinyasr_file_new": ([ct.c_void_p, ct.c_char_p, ct.c_uint32, ct.c_char_p, ct.c_size_t], ct.c_void_p),
        "tinyasr_file_push": ([ct.c_void_p, FLOAT_PTR, ct.c_size_t], None),
        "tinyasr_file_finish": ([ct.c_void_p], None),
        "tinyasr_file_next": ([ct.c_void_p], ct.c_char_p),
        "tinyasr_file_free": ([ct.c_void_p], None),
        "tinylid_load": ([ct.c_void_p, ct.c_size_t], ct.c_void_p),
        "tinylid_set_vad": ([ct.c_void_p, ct.c_void_p, ct.c_size_t], ct.c_int32),
        "tinylid_detect": ([ct.c_void_p, FLOAT_PTR, ct.c_size_t, ct.c_char_p,
                            ct.c_char_p, ct.c_size_t, ct.POINTER(ct.c_float)], ct.c_int32),
        "tinylid_free": ([ct.c_void_p], None),
    }
    for symbol, (args, result) in signatures.items():
        function = getattr(lib, symbol)
        function.argtypes = args
        function.restype = result
    if lib.tinyasr_version() < 10:
        raise RuntimeError("TinyASR library API version 10 or newer is required.")
    return lib


def check_model_status(model_dir):
    required = list(MODEL_FILES.values()) + ["silero_vad.onnx", "tinylid.bin"]
    missing = [name for name in required if not (model_dir / name).is_file()]
    errors = []
    if missing:
        errors.append("Missing unpacked TinyASR files: " + ", ".join(missing))
    if not shutil.which("ffmpeg"):
        errors.append("FFmpeg is required to decode WhatsApp audio.")
    try:
        open_library(model_dir)
    except (OSError, AttributeError, RuntimeError) as error:
        errors.append(str(error))
    return {
        "ok": True, "model": "tinyasr", "model_repo": MODEL_REPO,
        "model_dir": str(model_dir), "resolved_path": str(model_dir),
        "available": not errors, "missingFiles": missing,
        "error": "; ".join(errors) if errors else None,
    }


class TinyASRTranscriber:
    def __init__(self, model_dir):
        self.model_dir = model_dir
        self.lib = None
        self.model = None
        self.model_file = None
        self.lid = None

    def close(self):
        if self.model:
            self.lib.tinyasr_free(self.model)
            self.model = None
            self.model_file = None
        if self.lid:
            self.lib.tinylid_free(self.lid)
            self.lid = None

    def detect_language(self, pcm):
        if not self.lid:
            data = (self.model_dir / "tinylid.bin").read_bytes()
            self.lid = self.lib.tinylid_load(data, len(data))
            if not self.lid:
                raise RuntimeError("Could not load TinyLID language detection weights.")
            vad = (self.model_dir / "silero_vad.onnx").read_bytes()
            if self.lib.tinylid_set_vad(self.lid, vad, len(vad)) != 0:
                self.lib.tinylid_free(self.lid)
                self.lid = None
                raise RuntimeError("Could not load TinyLID voice activity detection weights.")
        # TinyLID uses the first 30 seconds of speech; allow initial pauses.
        data = pcm.read(60 * 16000 * 4)
        pcm.seek(0)
        samples = (ct.c_float * (len(data) // 4)).from_buffer_copy(data)
        language = ct.create_string_buffer(32)
        probability = ct.c_float()
        result = self.lib.tinylid_detect(
            self.lid, samples, len(samples), b"en,ur,es,de",
            language, len(language), ct.byref(probability),
        )
        if result < 0:
            raise RuntimeError("TinyASR language detection failed.")
        # Follow upstream's low-confidence fallback; never pass 'auto' to TinyASR.
        return language.value.decode() if result == 1 and probability.value >= 0.4 else "en"

    def load_model(self, language):
        filename = MODEL_FILES[language]
        if self.model and self.model_file == filename:
            return
        if self.model:
            self.lib.tinyasr_free(self.model)
            self.model = None
            self.model_file = None
        error = ct.create_string_buffer(512)
        self.model = self.lib.tinyasr_load_file(
            os.fsencode(self.model_dir / filename),
            os.fsencode(self.model_dir / "silero_vad.onnx"), error, len(error),
        )
        if not self.model:
            raise RuntimeError(error.value.decode("utf-8", "replace") or "Could not load TinyASR weights.")
        self.model_file = filename

    def transcribe(self, audio_path, language="auto"):
        audio_path = Path(audio_path).expanduser().resolve(strict=True)
        if not audio_path.is_file() or audio_path.stat().st_size == 0:
            raise ValueError("Audio file must be a nonempty regular file.")
        language = (language or "auto").lower()
        language = "ur" if language == "hi" else language
        if language != "auto" and language not in MODEL_FILES:
            raise ValueError("TinyASR supports en, ur, es, de, or auto in this integration.")
        if not self.lib:
            self.lib = open_library(self.model_dir)
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("FFmpeg is required to decode WhatsApp audio.")
        started = time.monotonic()
        # Keep decoded audio on temporary disk rather than holding long recordings in RAM.
        with tempfile.TemporaryFile() as pcm:
            decoded = subprocess.run(
                [ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
                 "-i", str(audio_path), "-vn", "-ac", "1", "-ar", "16000",
                 "-f", "f32le" if sys.byteorder == "little" else "f32be", "pipe:1"],
                stdout=pcm, stderr=subprocess.PIPE, timeout=60, check=False,
            )
            if decoded.returncode:
                raise RuntimeError("FFmpeg could not decode this audio file.")
            duration = pcm.tell() / (16000 * 4)
            if not duration:
                raise ValueError("Audio file contains no decodable samples.")
            pcm.seek(0)
            if language == "auto":
                language = self.detect_language(pcm)
            self.load_model(language)
            error = ct.create_string_buffer(512)
            session = self.lib.tinyasr_file_new(self.model, language.encode(), 0, error, len(error))
            if not session:
                raise RuntimeError(error.value.decode("utf-8", "replace") or "Could not start TinyASR.")
            words = []

            def drain():
                while True:
                    result = self.lib.tinyasr_file_next(session)
                    if result is None:
                        break
                    words.extend(json.loads(result))

            try:
                while True:
                    data = pcm.read(16000 * 4)
                    if not data:
                        break
                    samples = (ct.c_float * (len(data) // 4)).from_buffer_copy(data)
                    self.lib.tinyasr_file_push(session, samples, len(samples))
                    drain()
                self.lib.tinyasr_file_finish(session)
                drain()
            finally:
                self.lib.tinyasr_file_free(session)

        text = "".join(("" if i == 0 or word.get("join") else " ") + word["text"]
                       for i, word in enumerate(words)).strip()
        elapsed = time.monotonic() - started
        segments = [{
            "id": 0, "start": words[0]["start"], "end": words[-1]["end"],
            "language": language, "text": text,
            "words": [{"word": w["text"], "start": w["start"], "end": w["end"]} for w in words],
        }] if words else []
        return {
            "ok": True, "text": text, "formattedText": text,
            "language": language, "languages": [language], "isMultilingual": False,
            "isUrdu": language == "ur", "duration": round(duration, 3),
            "processingTime": round(elapsed, 3), "realTimeFactor": round(elapsed / duration, 3),
            "model": "tinyasr", "device": "cpu", "computeType": "int4", "segments": segments,
        }


def main():
    parser = argparse.ArgumentParser(description="Offline TinyASR transcription")
    parser.add_argument("audio", nargs="?")
    parser.add_argument("--model-dir", default=os.environ.get("WA_TINYASR_MODEL_DIR", str(DEFAULT_DIR)))
    parser.add_argument("--model-repo", default=MODEL_REPO)
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--compute-type", default="int4")
    parser.add_argument("--language", default="auto")
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--check-model", action="store_true")
    args = parser.parse_args()
    model_dir = Path(args.model_dir).expanduser().resolve()
    if args.check_model:
        status = check_model_status(model_dir)
        print(json.dumps(status))
        return 0 if status["available"] else 1
    transcriber = TinyASRTranscriber(model_dir)

    def execute(audio, language):
        try:
            return transcriber.transcribe(audio, language)
        except Exception as error:
            return {"ok": False, "error": {"code": "TRANSCRIPTION_FAILED", "message": str(error)}}

    try:
        if args.worker:
            print(json.dumps({"event": "ready", "model": "tinyasr"}), flush=True)
            for line in sys.stdin:
                if not line.strip():
                    continue
                try:
                    command = json.loads(line)
                    if command.get("action") != "transcribe":
                        raise ValueError("Only the transcribe worker action is supported.")
                    audio = command.get("audioPath")
                    if not audio:
                        raise ValueError("audioPath is required.")
                    response = execute(audio, command.get("language", "auto"))
                except Exception as error:
                    response = {"ok": False, "error": {"code": "BAD_REQUEST", "message": str(error)}}
                print(json.dumps(response, ensure_ascii=False), flush=True)
            return 0
        if not args.audio:
            parser.error("audio is required unless --worker or --check-model is used")
        response = execute(args.audio, args.language)
        print(json.dumps(response, ensure_ascii=False))
        return 0 if response["ok"] else 2
    finally:
        transcriber.close()


if __name__ == "__main__":
    sys.exit(main())
