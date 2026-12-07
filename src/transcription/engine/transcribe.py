#!/usr/bin/env python3
"""Local Whisper Large-v3 Turbo Transcription Engine for WhatsApp CLI.

Adapted from Local Voice Studio (tested offline STT implementation).
Uses faster-whisper (CTranslate2) with PyAV compatibility, Silero VAD,
word-level timestamps, and Urdu/Arabic RTL script detection.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

# PyAV 14+ compatibility: faster-whisper passes 'metadata_errors' which was removed in recent PyAV versions
try:
    import av
    _orig_av_open = av.open

    def _safe_av_open(*args, **kwargs):
        kwargs.pop("metadata_errors", None)
        return _orig_av_open(*args, **kwargs)

    av.open = _safe_av_open
except Exception:
    pass

DEFAULT_MODEL_REPO = "deepdml/faster-whisper-large-v3-turbo-ct2"
DEFAULT_MODEL_KEY = "whisper-large-v3-turbo"
DEFAULT_CACHE_DIR = os.path.expanduser("~/.cache/local_voice_studio/models")
FALLBACK_CACHE_DIR = os.path.expanduser("~/.cache/whatsapp-cli/models")

URDU_ARABIC_PATTERN = re.compile(r"[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]")
DEVANAGARI_PATTERN = re.compile(r"[\u0900-\u097F]")
SPANISH_PATTERN = re.compile(
    r"[¿¡]|(?:\b(?:hola|qué tal|que tal|cómo estás|como estas|gracias|amigo|amiga|buenos días|buenas noches|por favor)\b)",
    re.IGNORECASE,
)
GERMAN_PATTERN = re.compile(
    r"\b(?:und|der|die|das|ich|nicht|sie|es|ist|du|wir|ihr|guten tag|guten morgen|guten abend|danke|bitte|wie gehts|wie geht\'s|tschüss|auf wiedersehen|ja|nein|alles klar)\b",
    re.IGNORECASE,
)
ENGLISH_COMMON_PATTERN = re.compile(
    r"\b(?:hello|hi|hey|how are you|how r u|what\'s up|whats up|good|great|fine|thanks|thank you|see you|bye|okay|ok|yeah|yes|no)\b",
    re.IGNORECASE,
)

TARGET_LANGUAGES = ["en", "es", "de", "ur"]
TARGET_LANGUAGE_SET = set(TARGET_LANGUAGES)


def is_urdu_or_arabic(text: str) -> bool:
    """Check if the text contains Urdu/Arabic characters."""
    return bool(URDU_ARABIC_PATTERN.search(text))


def select_target_language(
    all_language_probs: Optional[List[tuple]] = None,
    text: str = "",
    detected_lang: Optional[str] = None,
) -> str:
    """Strictly constrain speech language to one of 4 allowed languages: en, es, de, ur.
    
    Spoken Urdu/Hindustani is strictly classified as Urdu (ur) and never Hindi (hi).
    """
    # 1. Direct character set cues
    if is_urdu_or_arabic(text) or DEVANAGARI_PATTERN.search(text):
        return "ur"
    if SPANISH_PATTERN.search(text):
        return "es"
    if GERMAN_PATTERN.search(text):
        return "de"
    if ENGLISH_COMMON_PATTERN.search(text):
        return "en"

    # 2. Score target candidates from model probabilities
    probs = dict(all_language_probs or [])
    ur_score = (
        probs.get("ur", 0.0)
        + probs.get("hi", 0.0)
        + probs.get("ar", 0.0) * 0.8
        + probs.get("fa", 0.0) * 0.8
        + probs.get("ps", 0.0) * 0.8
        + probs.get("sd", 0.0) * 0.8
    )
    en_score = probs.get("en", 0.0)
    es_score = (
        probs.get("es", 0.0)
        + probs.get("pt", 0.0) * 0.5
        + probs.get("it", 0.0) * 0.5
        + probs.get("gl", 0.0) * 0.5
        + probs.get("ca", 0.0) * 0.5
    )
    de_score = (
        probs.get("de", 0.0)
        + probs.get("nl", 0.0) * 0.5
        + probs.get("lb", 0.0) * 0.5
        + probs.get("yi", 0.0) * 0.5
    )

    scores = {
        "ur": ur_score,
        "en": en_score,
        "es": es_score,
        "de": de_score,
    }
    best_lang = max(scores, key=scores.get)

    if detected_lang and detected_lang.lower() in TARGET_LANGUAGE_SET:
        if scores.get(detected_lang.lower(), 0.0) > 0.15:
            return detected_lang.lower()

    return best_lang


def refine_detected_language(text: str, detected_lang: str, prob: float = 1.0) -> str:
    """Backwards-compatible wrapper that constrains language to en, es, de, or ur."""
    return select_target_language(None, text, detected_lang)


def resolve_model_dir(preferred_dir: Optional[str] = None) -> str:
    """Resolve model cache directory, checking preferred, default, and fallback paths."""
    if preferred_dir:
        expanded = os.path.expanduser(preferred_dir)
        if os.path.isdir(expanded):
            return expanded

    env_dir = os.environ.get("WA_WHISPER_MODEL_DIR")
    if env_dir:
        expanded = os.path.expanduser(env_dir)
        if os.path.isdir(expanded):
            return expanded

    if os.path.isdir(DEFAULT_CACHE_DIR):
        return DEFAULT_CACHE_DIR

    return FALLBACK_CACHE_DIR


def check_model_availability(model_dir: str, model_repo: str = DEFAULT_MODEL_REPO) -> Dict[str, Any]:
    """Check if the model snapshot or binary exists locally without network requests."""
    expanded_dir = Path(os.path.expanduser(model_dir)).resolve()

    # Look for repo snapshot folder (HuggingFace Hub style)
    repo_folder_name = "models--" + model_repo.replace("/", "--")
    hub_folder = expanded_dir / repo_folder_name

    # Direct model directory (e.g. if downloaded into a plain directory)
    has_direct_bin = (expanded_dir / "model.bin").is_file()

    has_hub_snapshot = False
    snapshot_path = None
    if hub_folder.is_dir():
        snapshots_dir = hub_folder / "snapshots"
        if snapshots_dir.is_dir():
            for child in snapshots_dir.iterdir():
                if child.is_dir() and (child / "model.bin").exists():
                    has_hub_snapshot = True
                    snapshot_path = str(child)
                    break

    available = has_direct_bin or has_hub_snapshot
    active_path = str(expanded_dir) if has_direct_bin else (snapshot_path or str(hub_folder))

    return {
        "available": available,
        "model_dir": str(expanded_dir),
        "model_repo": model_repo,
        "resolved_path": active_path,
        "has_hub_snapshot": has_hub_snapshot,
        "has_direct_bin": has_direct_bin,
    }


class WhisperTranscriber:
    """Manages the lifecycle and transcription execution for Faster-Whisper."""

    def __init__(
        self,
        model_dir: Optional[str] = None,
        model_repo: str = DEFAULT_MODEL_REPO,
        device: str = "auto",
        compute_type: str = "auto",
        local_files_only: bool = True,
        cpu_threads: Optional[int] = None,
    ):
        self.model_dir = resolve_model_dir(model_dir)
        self.model_repo = model_repo
        self.requested_device = device
        self.requested_compute_type = compute_type
        self.local_files_only = local_files_only
        self.cpu_threads = cpu_threads or max(1, (os.cpu_count() or 4) // 2)

        self._model = None
        self.active_device = "cpu"
        self.active_compute_type = "int8"
        self.is_loaded = False

    def load(self) -> None:
        """Load WhisperModel into memory with auto hardware detection."""
        if self.is_loaded and self._model is not None:
            return

        from faster_whisper import WhisperModel

        # Hardware selection
        if self.requested_device == "auto":
            try:
                import torch
                self.active_device = "cuda" if torch.cuda.is_available() else "cpu"
            except Exception:
                self.active_device = "cpu"
        else:
            self.active_device = self.requested_device.lower()

        # Compute type selection
        if self.requested_compute_type == "auto":
            self.active_compute_type = "float16" if self.active_device == "cuda" else "int8"
        else:
            self.active_compute_type = self.requested_compute_type.lower()

        status = check_model_availability(self.model_dir, self.model_repo)
        if self.local_files_only and not status["available"]:
            raise FileNotFoundError(
                f"Whisper large-v3-turbo model weights not found in '{self.model_dir}'. "
                f"Run setup or ensure '{self.model_repo}' is cached locally."
            )

        self._model = WhisperModel(
            self.model_repo,
            device=self.active_device,
            compute_type=self.active_compute_type,
            cpu_threads=self.cpu_threads,
            download_root=self.model_dir,
            local_files_only=self.local_files_only,
        )
        self.is_loaded = True

    def transcribe_file(
        self,
        audio_path: str,
        language: Optional[str] = None,
        task: str = "transcribe",
    ) -> Dict[str, Any]:
        """Transcribe an audio file and return structured transcription result.
        
        Supports multilingual code-switching by segmenting speech with Silero VAD
        and detecting language per sentence/chunk when language is auto or None.
        """
        if not self.is_loaded or self._model is None:
            self.load()

        resolved_path = str(Path(audio_path).resolve())
        if not os.path.isfile(resolved_path):
            raise FileNotFoundError(f"Audio file not found: {resolved_path}")

        file_size = os.path.getsize(resolved_path)
        if file_size == 0:
            raise ValueError(f"Audio file is empty: {resolved_path}")

        lang = None if (not language or language == "auto") else language.lower()
        if lang == "hi":
            lang = "ur"
        elif lang is not None and lang not in TARGET_LANGUAGE_SET:
            lang = None

        start_time = time.time()

        # Case 1: Specific language explicitly requested by caller (es, de, or forced en)
        if lang is not None and lang in ["es", "de"]:
            segments_gen, info = self._model.transcribe(
                resolved_path,
                language=lang,
                task=task,
                vad_filter=True,
                vad_parameters=dict(min_silence_duration_ms=500),
                word_timestamps=True,
            )

            segments = []
            full_text_parts = []
            for seg in segments_gen:
                words = []
                for w in (seg.words or []):
                    words.append({
                        "word": w.word,
                        "start": round(w.start, 3),
                        "end": round(w.end, 3),
                        "probability": round(getattr(w, "probability", 1.0), 3),
                    })
                seg_text = seg.text.strip()
                segments.append({
                    "id": seg.id,
                    "start": round(seg.start, 3),
                    "end": round(seg.end, 3),
                    "language": lang,
                    "text": seg_text,
                    "words": words,
                    "avgLogprob": round(getattr(seg, "avg_logprob", 0.0), 3),
                    "noSpeechProb": round(getattr(seg, "no_speech_prob", 0.0), 3),
                })
                if seg_text:
                    full_text_parts.append(seg_text)

            elapsed = time.time() - start_time
            duration = float(info.duration) if info.duration else 0.0
            rtf = (elapsed / duration) if duration > 0 else 0.0
            full_text = " ".join(full_text_parts).strip()
            urdu_detected = lang == "ur" or is_urdu_or_arabic(full_text)

            return {
                "ok": True,
                "text": full_text,
                "formattedText": full_text,
                "language": lang,
                "languages": [lang],
                "isMultilingual": False,
                "isUrdu": urdu_detected,
                "duration": round(duration, 3),
                "processingTime": round(elapsed, 3),
                "realTimeFactor": round(rtf, 3),
                "model": DEFAULT_MODEL_KEY,
                "device": self.active_device,
                "computeType": self.active_compute_type,
                "segments": segments,
            }

        # Case 2: Auto-detect / Multilingual code-switching
        from faster_whisper.audio import decode_audio
        from faster_whisper.vad import get_speech_timestamps

        audio = decode_audio(resolved_path, sampling_rate=16000)
        audio_duration = len(audio) / 16000.0

        # Extract speech segments with Silero VAD
        speech_timestamps = get_speech_timestamps(
            audio,
            min_silence_duration_ms=400,
            speech_pad_ms=200,
        )

        # If single speech chunk or audio is very short, run single-pass transcribe
        if len(speech_timestamps) <= 1 or audio_duration < 2.5:
            segments_gen, info = self._model.transcribe(
                resolved_path,
                language=None,
                task=task,
                vad_filter=True,
                vad_parameters=dict(min_silence_duration_ms=500),
                word_timestamps=True,
            )
            segments = []
            full_text_parts = []
            for seg in segments_gen:
                words = []
                for w in (seg.words or []):
                    words.append({
                        "word": w.word,
                        "start": round(w.start, 3),
                        "end": round(w.end, 3),
                        "probability": round(getattr(w, "probability", 1.0), 3),
                    })
                seg_text = seg.text.strip()
                segments.append({
                    "id": seg.id,
                    "start": round(seg.start, 3),
                    "end": round(seg.end, 3),
                    "language": (info.language or "en").lower(),
                    "text": seg_text,
                    "words": words,
                    "avgLogprob": round(getattr(seg, "avg_logprob", 0.0), 3),
                    "noSpeechProb": round(getattr(seg, "no_speech_prob", 0.0), 3),
                })
                if seg_text:
                    full_text_parts.append(seg_text)

            full_text = " ".join(full_text_parts).strip()
            target_lang = select_target_language(
                info.all_language_probs, full_text, info.language
            )

            if target_lang == "ur" and (
                DEVANAGARI_PATTERN.search(full_text)
                or not is_urdu_or_arabic(full_text)
                or (info.language or "").lower() == "hi"
            ):
                # Re-transcribe as ur for authentic Perso-Arabic script
                ur_segs, _ = self._model.transcribe(
                    resolved_path,
                    language="ur",
                    task=task,
                    word_timestamps=True,
                )
                ur_parts = [s.text.strip() for s in ur_segs if s.text.strip()]
                if ur_parts:
                    full_text = " ".join(ur_parts).strip()
                    segments = []
                    for seg in ur_segs:
                        words = []
                        for w in (seg.words or []):
                            words.append({
                                "word": w.word,
                                "start": round(w.start, 3),
                                "end": round(w.end, 3),
                                "probability": round(getattr(w, "probability", 1.0), 3),
                            })
                        segments.append({
                            "id": seg.id,
                            "start": round(seg.start, 3),
                            "end": round(seg.end, 3),
                            "language": "ur",
                            "text": seg.text.strip(),
                            "words": words,
                            "avgLogprob": round(getattr(seg, "avg_logprob", 0.0), 3),
                            "noSpeechProb": round(getattr(seg, "no_speech_prob", 0.0), 3),
                        })

            for s in segments:
                s["language"] = target_lang

            elapsed = time.time() - start_time
            duration = float(info.duration) if info.duration else audio_duration
            rtf = (elapsed / duration) if duration > 0 else 0.0
            urdu_detected = target_lang == "ur" or is_urdu_or_arabic(full_text)

            return {
                "ok": True,
                "text": full_text,
                "formattedText": full_text,
                "language": target_lang,
                "languages": [target_lang],
                "isMultilingual": False,
                "isUrdu": urdu_detected,
                "duration": round(duration, 3),
                "processingTime": round(elapsed, 3),
                "realTimeFactor": round(rtf, 3),
                "model": DEFAULT_MODEL_KEY,
                "device": self.active_device,
                "computeType": self.active_compute_type,
                "segments": segments,
            }

        # Multiple speech chunks: Transcribe each chunk independently to detect code-switching
        raw_segments = []
        for i, ts in enumerate(speech_timestamps):
            chunk_start_s = round(ts["start"] / 16000.0, 3)
            chunk_end_s = round(ts["end"] / 16000.0, 3)
            chunk_audio = audio[ts["start"]:ts["end"]]
            if len(chunk_audio) < 1600:  # < 0.1s
                continue

            chunk_segs, chunk_info = self._model.transcribe(
                chunk_audio,
                language=None,
                task=task,
                word_timestamps=True,
            )

            chunk_text_parts = []
            chunk_words = []
            avg_logprob = 0.0
            no_speech_prob = 0.0

            for s in chunk_segs:
                s_text = s.text.strip()
                if s_text:
                    chunk_text_parts.append(s_text)
                avg_logprob = getattr(s, "avg_logprob", 0.0)
                no_speech_prob = getattr(s, "no_speech_prob", 0.0)
                for w in (s.words or []):
                    chunk_words.append({
                        "word": w.word,
                        "start": round(chunk_start_s + w.start, 3),
                        "end": round(chunk_start_s + w.end, 3),
                        "probability": round(getattr(w, "probability", 1.0), 3),
                    })

            chunk_text = " ".join(chunk_text_parts).strip()
            if not chunk_text:
                continue

            chunk_lang = (chunk_info.language or "en").lower()
            chunk_prob = float(chunk_info.language_probability or 1.0)

            # Strictly constrain to the 4 allowed languages: en, es, de, ur
            target_lang = select_target_language(
                chunk_info.all_language_probs, chunk_text, chunk_lang
            )

            # 1. Hindi/Urdu handling: If target is ur, ensure authentic Perso-Arabic script
            if target_lang == "ur" and (
                DEVANAGARI_PATTERN.search(chunk_text)
                or not is_urdu_or_arabic(chunk_text)
                or chunk_lang == "hi"
            ):
                ur_segs, _ = self._model.transcribe(
                    chunk_audio,
                    language="ur",
                    task=task,
                    word_timestamps=True,
                )
                ur_parts = [s.text.strip() for s in ur_segs if s.text.strip()]
                ur_text = " ".join(ur_parts).strip()
                if ur_text:
                    chunk_text = ur_text
                    chunk_words = []
                    for s in ur_segs:
                        for w in (s.words or []):
                            chunk_words.append({
                                "word": w.word,
                                "start": round(chunk_start_s + w.start, 3),
                                "end": round(chunk_start_s + w.end, 3),
                                "probability": round(getattr(w, "probability", 1.0), 3),
                            })

            # 2. Spanish handling (including "Hola" recovery from French false-positives)
            elif target_lang == "es" or (
                chunk_lang == "fr"
                and not ENGLISH_COMMON_PATTERN.search(chunk_text)
                and not is_urdu_or_arabic(chunk_text)
            ):
                es_segs, _ = self._model.transcribe(
                    chunk_audio,
                    language="es",
                    task=task,
                    word_timestamps=True,
                )
                es_parts = [s.text.strip() for s in es_segs if s.text.strip()]
                es_text = " ".join(es_parts).strip()
                if es_text.lower().startswith("hola") or SPANISH_PATTERN.search(es_text) or target_lang == "es":
                    chunk_text = es_text
                    target_lang = "es"
                    chunk_words = []
                    for s in es_segs:
                        for w in (s.words or []):
                            chunk_words.append({
                                "word": w.word,
                                "start": round(chunk_start_s + w.start, 3),
                                "end": round(chunk_start_s + w.end, 3),
                                "probability": round(getattr(w, "probability", 1.0), 3),
                            })

            # 3. German handling
            elif target_lang == "de":
                if not GERMAN_PATTERN.search(chunk_text) and chunk_lang != "de":
                    de_segs, _ = self._model.transcribe(
                        chunk_audio,
                        language="de",
                        task=task,
                        word_timestamps=True,
                    )
                    de_parts = [s.text.strip() for s in de_segs if s.text.strip()]
                    de_text = " ".join(de_parts).strip()
                    if de_text:
                        chunk_text = de_text
                        chunk_words = []
                        for s in de_segs:
                            for w in (s.words or []):
                                chunk_words.append({
                                    "word": w.word,
                                    "start": round(chunk_start_s + w.start, 3),
                                    "end": round(chunk_start_s + w.end, 3),
                                    "probability": round(getattr(w, "probability", 1.0), 3),
                                })

            final_lang = target_lang if target_lang in TARGET_LANGUAGE_SET else "en"

            raw_segments.append({
                "start": chunk_start_s,
                "end": chunk_end_s,
                "language": final_lang,
                "text": chunk_text,
                "words": chunk_words,
                "avgLogprob": round(avg_logprob, 3),
                "noSpeechProb": round(no_speech_prob, 3),
            })

        # Merge adjacent segments with the same detected language
        merged_segments = []
        for seg in raw_segments:
            if merged_segments and merged_segments[-1]["language"] == seg["language"]:
                merged_segments[-1]["end"] = seg["end"]
                merged_segments[-1]["text"] = merged_segments[-1]["text"] + " " + seg["text"]
                merged_segments[-1]["words"].extend(seg["words"])
            else:
                merged_segments.append(dict(seg))

        for idx, m in enumerate(merged_segments):
            m["id"] = idx + 1

        unique_languages = list(dict.fromkeys(m["language"] for m in merged_segments))
        is_multilingual = len(unique_languages) > 1
        primary_lang = unique_languages[0] if unique_languages else "en"
        full_text = " ".join(m["text"] for m in merged_segments).strip()

        if is_multilingual:
            formatted_lines = [
                f"[{m['language'].upper()}]: {m['text']}" for m in merged_segments
            ]
            formatted_text = "\n".join(formatted_lines)
        else:
            formatted_text = full_text

        urdu_detected = "ur" in unique_languages or is_urdu_or_arabic(full_text)
        elapsed = time.time() - start_time
        rtf = (elapsed / audio_duration) if audio_duration > 0 else 0.0

        return {
            "ok": True,
            "text": full_text,
            "formattedText": formatted_text,
            "language": primary_lang,
            "languages": unique_languages,
            "isMultilingual": is_multilingual,
            "isUrdu": urdu_detected,
            "duration": round(audio_duration, 3),
            "processingTime": round(elapsed, 3),
            "realTimeFactor": round(rtf, 3),
            "model": DEFAULT_MODEL_KEY,
            "device": self.active_device,
            "computeType": self.active_compute_type,
            "segments": merged_segments,
        }

    def unload(self) -> None:
        """Release model weights from memory."""
        if self._model is not None:
            del self._model
            self._model = None
        self.is_loaded = False


def run_worker_loop(transcriber: WhisperTranscriber) -> None:
    """Persistent JSON-RPC loop reading commands from stdin and replying via stdout."""
    # Send ready notification
    sys.stdout.write(json.dumps({"event": "ready", "model": DEFAULT_MODEL_KEY}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        try:
            cmd_data = json.loads(line)
        except Exception as err:
            sys.stdout.write(json.dumps({"ok": False, "error": {"code": "PARSE_ERROR", "message": str(err)}}) + "\n")
            sys.stdout.flush()
            continue

        action = cmd_data.get("action") or cmd_data.get("command")

        if action == "ping":
            sys.stdout.write(json.dumps({"ok": True, "pong": True, "loaded": transcriber.is_loaded}) + "\n")
            sys.stdout.flush()
            continue

        if action == "status":
            avail = check_model_availability(transcriber.model_dir, transcriber.model_repo)
            sys.stdout.write(json.dumps({
                "ok": True,
                "status": {
                    "isLoaded": transcriber.is_loaded,
                    "model": DEFAULT_MODEL_KEY,
                    "modelRepo": transcriber.model_repo,
                    "modelDir": transcriber.model_dir,
                    "device": transcriber.active_device,
                    "computeType": transcriber.active_compute_type,
                    "modelAvailable": avail["available"],
                }
            }) + "\n")
            sys.stdout.flush()
            continue

        if action == "load":
            try:
                transcriber.load()
                sys.stdout.write(json.dumps({
                    "ok": True,
                    "loaded": True,
                    "device": transcriber.active_device,
                    "computeType": transcriber.active_compute_type,
                }) + "\n")
            except Exception as err:
                sys.stdout.write(json.dumps({"ok": False, "error": {"code": "LOAD_ERROR", "message": str(err)}}) + "\n")
            sys.stdout.flush()
            continue

        if action == "unload":
            transcriber.unload()
            sys.stdout.write(json.dumps({"ok": True, "unloaded": True}) + "\n")
            sys.stdout.flush()
            continue

        if action == "transcribe":
            audio_path = cmd_data.get("audioPath") or cmd_data.get("audio_path")
            language = cmd_data.get("language")
            if not audio_path:
                sys.stdout.write(json.dumps({"ok": False, "error": {"code": "BAD_REQUEST", "message": "audioPath is required"}}) + "\n")
                sys.stdout.flush()
                continue

            try:
                result = transcriber.transcribe_file(audio_path, language=language)
                sys.stdout.write(json.dumps(result) + "\n")
            except Exception as err:
                sys.stdout.write(json.dumps({"ok": False, "error": {"code": "TRANSCRIPTION_FAILED", "message": str(err)}}) + "\n")
            sys.stdout.flush()
            continue

        if action == "exit" or action == "quit":
            transcriber.unload()
            sys.stdout.write(json.dumps({"ok": True, "exited": True}) + "\n")
            sys.stdout.flush()
            break

        sys.stdout.write(json.dumps({"ok": False, "error": {"code": "UNKNOWN_ACTION", "message": f"Unknown action: {action}"}}) + "\n")
        sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser(description="Whisper large-v3-turbo CLI Runner")
    parser.add_argument("audio", nargs="?", help="Path to audio file to transcribe")
    parser.add_argument("--model-dir", default=None, help="Directory containing downloaded Whisper models")
    parser.add_argument("--model-repo", default=DEFAULT_MODEL_REPO, help="HuggingFace repo ID")
    parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"], help="Inference device")
    parser.add_argument("--compute-type", default="auto", choices=["auto", "int8", "float16", "float32"], help="Compute precision")
    parser.add_argument("--language", default="auto", help="Language code (e.g. 'ur', 'en', or 'auto')")
    parser.add_argument("--allow-download", action="store_true", help="Allow online model download if not cached")
    parser.add_argument("--worker", action="store_true", help="Run in persistent JSON-RPC worker loop via stdin/stdout")
    parser.add_argument("--check-model", action="store_true", help="Check if model files are present and exit")
    parser.add_argument("--download-model", action="store_true", help="Explicitly download model weights into model-dir")

    args = parser.parse_args()

    model_dir = resolve_model_dir(args.model_dir)

    # 1. Check model status
    if args.check_model:
        status = check_model_availability(model_dir, args.model_repo)
        print(json.dumps({"ok": True, "model": DEFAULT_MODEL_KEY, **status}, indent=2))
        sys.exit(0 if status["available"] else 1)

    # 2. Explicit model download command
    if args.download_model:
        print(f"Downloading '{args.model_repo}' into '{model_dir}'...")
        os.makedirs(model_dir, exist_ok=True)
        from faster_whisper import download_model
        download_model(args.model_repo, output_dir=model_dir)
        print("Download complete.")
        sys.exit(0)

    transcriber = WhisperTranscriber(
        model_dir=model_dir,
        model_repo=args.model_repo,
        device=args.device,
        compute_type=args.compute_type,
        local_files_only=not args.allow_download,
    )

    # 3. Persistent worker mode
    if args.worker:
        try:
            run_worker_loop(transcriber)
        except (KeyboardInterrupt, BrokenPipeError):
            pass
        sys.exit(0)

    # 4. Single-shot audio transcription
    if not args.audio:
        parser.print_help()
        sys.exit(1)

    try:
        result = transcriber.transcribe_file(args.audio, language=args.language)
        print(json.dumps(result, indent=2, ensure_ascii=False))
        sys.exit(0)
    except Exception as err:
        print(json.dumps({
            "ok": False,
            "error": {
                "code": "TRANSCRIPTION_FAILED",
                "message": str(err),
            }
        }, indent=2), file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
