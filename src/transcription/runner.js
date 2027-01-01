"use strict";

const { spawn, execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const readline = require("readline");
const {
  DEFAULT_MODEL_KEY,
  WHISPER_MODEL_REPO,
  WHISPER_CACHE_DIR,
  TINYASR_MODEL_KEY,
  TINYASR_MODEL_REPO,
  TINYASR_CACHE_DIR,
} = require("./constants");

const ENGINE_SCRIPT = path.join(__dirname, "engine", "transcribe.py");

/**
 * Finds the Python binary with faster-whisper available.
 */
function resolvePythonBinary(preferredBin = null) {
  if (preferredBin && typeof preferredBin === "string" && fs.existsSync(preferredBin)) {
    return preferredBin;
  }

  const envBin = process.env.WA_PYTHON_BIN || process.env.PYTHON_BIN;
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }

  // Check current Conda prefix or default Anaconda location
  const condaPython = "/home/hanzlaahmad/anaconda3/bin/python3";
  if (fs.existsSync(condaPython)) {
    return condaPython;
  }

  return "python3";
}

class TranscriptionRunner {
  constructor(options = {}) {
    const tinyasr = (options.modelKey || DEFAULT_MODEL_KEY) === TINYASR_MODEL_KEY;
    this.engineScript = tinyasr
      ? path.join(__dirname, "engine", "tinyasr.py")
      : ENGINE_SCRIPT;
    this.options = {
      modelKey: options.modelKey || DEFAULT_MODEL_KEY,
      modelRepo: options.modelRepo || (tinyasr ? TINYASR_MODEL_REPO : WHISPER_MODEL_REPO),
      modelDir: options.modelDir || (tinyasr ? TINYASR_CACHE_DIR : WHISPER_CACHE_DIR),
      device: options.device || (tinyasr ? "cpu" : "auto"),
      computeType: options.computeType || (tinyasr ? "int4" : "auto"),
      pythonBin: options.pythonBin || null,
      timeoutMs: options.timeoutMs || 120000, // 2 minutes max per audio file
      useWorker: options.useWorker !== false,
      ...options,
    };

    this.pythonBin = resolvePythonBinary(this.options.pythonBin);
    this._workerProcess = null;
    this._workerRl = null;
    this._workerReady = false;
    this._workerPendingPromise = null;
    this._isStartingWorker = false;
  }

  /**
   * Checks whether the model files exist locally.
   */
  async checkModelStatus() {
    return new Promise((resolve) => {
      const args = [
        this.engineScript,
        "--check-model",
        "--model-dir",
        this.options.modelDir,
        "--model-repo",
        this.options.modelRepo,
      ];

      execFile(
        this.pythonBin,
        args,
        { timeout: 10000 },
        (error, stdout, stderr) => {
          if (error && !stdout) {
            return resolve({
              available: false,
              modelKey: this.options.modelKey,
              modelRepo: this.options.modelRepo,
              modelDir: this.options.modelDir,
              error: (stderr || error.message).trim(),
            });
          }

          try {
            const parsed = JSON.parse(stdout);
            resolve({
              ...parsed,
              modelKey: this.options.modelKey,
            });
          } catch (_) {
            resolve({
              available: false,
              modelKey: this.options.modelKey,
              modelRepo: this.options.modelRepo,
              modelDir: this.options.modelDir,
              error: (stderr || stdout || "Failed to parse model status").trim(),
            });
          }
        }
      );
    });
  }

  /**
   * Spawns or re-attaches to the persistent Python worker process.
   */
  async _getWorker() {
    if (this._workerProcess && this._workerReady && !this._workerProcess.killed) {
      return this._workerProcess;
    }

    if (this._isStartingWorker && this._workerStartingPromise) {
      return this._workerStartingPromise;
    }

    this._isStartingWorker = true;
    this._workerStartingPromise = new Promise((resolve, reject) => {
      try {
        this._killWorker();

        const args = [
          this.engineScript,
          "--worker",
          "--model-dir",
          this.options.modelDir,
          "--model-repo",
          this.options.modelRepo,
          "--device",
          this.options.device,
          "--compute-type",
          this.options.computeType,
        ];

        const child = spawn(this.pythonBin, args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            PYTHONUNBUFFERED: "1",
          },
        });

        this._workerProcess = child;
        const rl = readline.createInterface({ input: child.stdout });
        this._workerRl = rl;

        let startupResolved = false;

        rl.on("line", (line) => {
          line = line.trim();
          if (!line) return;

          try {
            const parsed = JSON.parse(line);
            if (!startupResolved && parsed.event === "ready") {
              startupResolved = true;
              this._workerReady = true;
              this._isStartingWorker = false;
              resolve(child);
              return;
            }

            if (this._workerPendingPromise) {
              const { resolve: pResolve } = this._workerPendingPromise;
              this._workerPendingPromise = null;
              pResolve(parsed);
            }
          } catch (_) {}
        });

        child.stderr.on("data", () => {});

        child.on("error", (err) => {
          this._workerReady = false;
          this._isStartingWorker = false;
          if (!startupResolved) {
            startupResolved = true;
            reject(err);
          }
          if (this._workerPendingPromise) {
            const { reject: pReject } = this._workerPendingPromise;
            this._workerPendingPromise = null;
            pReject(err);
          }
        });

        child.on("exit", () => {
          this._workerReady = false;
          this._isStartingWorker = false;
          this._workerProcess = null;
          if (!startupResolved) {
            startupResolved = true;
            reject(new Error("Transcription worker exited prematurely during startup."));
          }
          if (this._workerPendingPromise) {
            const { reject: pReject } = this._workerPendingPromise;
            this._workerPendingPromise = null;
            pReject(new Error("Transcription worker process exited during execution."));
          }
        });

        // Startup timeout (15s)
        setTimeout(() => {
          if (!startupResolved) {
            startupResolved = true;
            this._isStartingWorker = false;
            this._killWorker();
            reject(new Error("Timed out waiting for transcription worker to initialize."));
          }
        }, 15000);
      } catch (err) {
        this._isStartingWorker = false;
        reject(err);
      }
    });

    return this._workerStartingPromise;
  }

  _killWorker() {
    this._workerReady = false;
    if (this._workerRl) {
      try {
        this._workerRl.close();
      } catch (_) {}
      this._workerRl = null;
    }
    if (this._workerProcess) {
      try {
        this._workerProcess.stdin.end();
        this._workerProcess.kill("SIGTERM");
      } catch (_) {}
      this._workerProcess = null;
    }
  }

  /**
   * Transcribes an audio file via the persistent worker, falling back to one-shot execution.
   *
   * @param {string} audioPath - Absolute path to audio file on disk
   * @param {object} [options] - Transcription options
   * @param {string} [options.language='auto'] - Language hint
   * @returns {Promise<object>} Standardized transcription result
   */
  async transcribe(audioPath, options = {}) {
    const resolvedPath = path.resolve(audioPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Audio file does not exist: ${resolvedPath}`);
    }

    const stat = fs.statSync(resolvedPath);
    if (stat.size === 0) {
      throw new Error(`Audio file is empty (0 bytes): ${resolvedPath}`);
    }

    // Try worker execution first if enabled
    if (this.options.useWorker) {
      try {
        const worker = await this._getWorker();
        const response = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            this._workerPendingPromise = null;
            this._killWorker();
            reject(
              new Error(
                `Transcription timed out after ${this.options.timeoutMs / 1000}s for ${resolvedPath}`
              )
            );
          }, this.options.timeoutMs);

          this._workerPendingPromise = {
            resolve: (res) => {
              clearTimeout(timeout);
              resolve(res);
            },
            reject: (err) => {
              clearTimeout(timeout);
              reject(err);
            },
          };

          const cmd = JSON.stringify({
            action: "transcribe",
            audioPath: resolvedPath,
            language: options.language || "auto",
          });
          worker.stdin.write(cmd + "\n");
        });

        if (response.ok) {
          return response;
        }

        const errCode = response.error?.code || "TRANSCRIPTION_FAILED";
        const errMsg = response.error?.message || "Transcription failed";
        const err = new Error(errMsg);
        err.code = errCode;
        throw err;
      } catch (workerErr) {
        // If worker fails on model availability or bad request, don't fallback to single-shot
        if (
          workerErr.code === "MODEL_NOT_FOUND" ||
          workerErr.message.includes("model weights not found")
        ) {
          throw workerErr;
        }
        // Fallback to single-shot if worker failed
        return this._transcribeSingleShot(resolvedPath, options);
      }
    }

    return this._transcribeSingleShot(resolvedPath, options);
  }

  /**
   * One-shot subprocess execution.
   */
  async _transcribeSingleShot(audioPath, options = {}) {
    return new Promise((resolve, reject) => {
      const args = [
        this.engineScript,
        audioPath,
        "--model-dir",
        this.options.modelDir,
        "--model-repo",
        this.options.modelRepo,
        "--device",
        this.options.device,
        "--compute-type",
        this.options.computeType,
        "--language",
        options.language || "auto",
      ];

      execFile(
        this.pythonBin,
        args,
        { timeout: this.options.timeoutMs, maxBuffer: 10 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            let errMsg = stderr || error.message || "Subprocess failed";
            try {
              const errParsed = JSON.parse(stderr || stdout);
              if (errParsed.error?.message) errMsg = errParsed.error.message;
            } catch (_) {}
            const err = new Error(errMsg.trim());
            err.code = "TRANSCRIPTION_FAILED";
            return reject(err);
          }

          try {
            const parsed = JSON.parse(stdout);
            if (parsed.ok) {
              return resolve(parsed);
            }
            const err = new Error(parsed.error?.message || "Transcription failed");
            err.code = parsed.error?.code || "TRANSCRIPTION_FAILED";
            reject(err);
          } catch (jsonErr) {
            reject(
              new Error(
                `Failed to parse transcription engine output: ${stdout.slice(0, 200)}`
              )
            );
          }
        }
      );
    });
  }

  shutdown() {
    this._killWorker();
  }
}

module.exports = {
  TranscriptionRunner,
  resolvePythonBinary,
};
