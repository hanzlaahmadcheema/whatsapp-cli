# Telegram TinyASR (default)

Voice notes are transcribed locally by default with
[TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR).
Whisper remains available as an explicit option. This adapter uses the upstream C API through Python's
standard-library `ctypes`; it does not require faster-whisper or new npm packages.
Python 3 and FFmpeg on `PATH` are required. No models or libraries are installed
or downloaded automatically.

## Prepare the runtime

Build a shared library from the [upstream Rust source](https://github.com/dkaraush/tinyasr)
with a Rust toolchain supporting edition 2024. In that source checkout, run manually:

```sh
cargo rustc --release --features c-api --lib --crate-type cdylib
```

Set `WA_TINYASR_LIBRARY` to the absolute path of the resulting
`target/release/libtinyasr.so` (Linux), `libtinyasr.dylib` (macOS), or
`tinyasr.dll` (Windows). API version 10 or newer is required. You may instead place
the shared library directly in the model directory below.

## Prepare the models

Download the following files from the official
[model directory](https://huggingface.co/TelegramMessenger/TinyASR/tree/main/models)
and unpack their gzip compression into `~/.cache/whatsapp-cli/models/tinyasr/`:

| Download | Unpacked filename | Purpose |
| --- | --- | --- |
| `en-ru-uk.tzf.gz` | `en-ru-uk.tzf` | English |
| `hi-mr-ur.tzf.gz` | `hi-mr-ur.tzf` | Urdu |
| `en-es-it-pt.tzf.gz` | `en-es-it-pt.tzf` | Spanish |
| `fr-de.tzf.gz` | `fr-de.tzf` | German |
| `silero_vad.onnx.gz` | `silero_vad.onnx` | Speech detection |
| `tinylid.bin.gz` | `tinylid.bin` | Language detection |

Use files compatible with your native library: the minimum API version for each
file is recorded in the official
[models.json](https://huggingface.co/TelegramMessenger/TinyASR/blob/main/models.json).
The native loader also validates the weights when loading them. Set
`WA_TINYASR_MODEL_DIR` to use a different directory containing the unpacked files.
The status check requires all six files for the four-language setup.

## Select the engine

Set these environment variables for the daemon's next start:

```sh
export WA_TINYASR_LIBRARY=/absolute/path/to/libtinyasr.so
# Optional cache location:
export WA_TINYASR_MODEL_DIR=/absolute/path/to/unpacked/models
```

For a managed daemon, configure its service environment; exporting variables in a
terminal does not update an already running service. No model selection variable
is needed for TinyASR. To use Whisper instead, set
`WA_TRANSCRIPTION_MODEL=whisper-large-v3-turbo` for the daemon's next start.
Remove that override (or set it to `tinyasr`) to return to TinyASR.

The existing `wa transcribe status`, `run`, `retry`, `list`, and `show` commands
use the selected daemon engine. Status reports missing files or runtime setup.
The adapter decodes WhatsApp audio with FFmpeg, uses CPU INT4 recognition, and
keeps the latest speech model loaded between jobs. Audio stays on this machine;
decoded temporary audio is removed when each job ends.

The supported language hints are `en`, `ur`, `es`, `de`, and `auto`; `hi` retains
the existing Urdu mapping. Auto mode uses TinyLID to choose one of those four
languages, with English as the low-confidence fallback. TinyASR recognizes one
language per recording, so this adapter does not provide Whisper's within-recording
language switching. Other TinyASR language packs and optional paragraph formatting
are outside this addition.

## Manual verification

After preparing the runtime and weights, check them without starting the daemon:

```sh
python3 src/transcription/engine/tinyasr.py --check-model
python3 src/transcription/engine/tinyasr.py /absolute/path/to/voice-note.ogg --language ur
```

Check explicit and auto language recognition with real English, Urdu, Spanish,
and German recordings, then verify a voice note through the existing queue when
you next start the daemon with TinyASR selected. Model status checks file presence
and the native API; successful transcription additionally validates the model contents.

TinyASR's library and models use the upstream Apache-2.0 license; no upstream
library or model files are bundled here. See the
[upstream integration guide](https://github.com/dkaraush/tinyasr/blob/main/INTEGRATION.md).
