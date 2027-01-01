"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");

const {
  isAudioMessage,
  isVoiceNote,
  extractAudioInfo,
} = require("../../src/transcription/detector");
const { TranscriptionStore } = require("../../src/transcription/store");
const { TranscriptionRunner } = require("../../src/transcription/runner");
const { TranscriptionManager } = require("../../src/transcription/manager");
const {
  TRANSCRIPTION_STATUS,
  DEFAULT_TRANSCRIPTION_CONFIG,
} = require("../../src/transcription/constants");
const { DaemonServer } = require("../../src/daemon/server");
const { WhatsAppMcpClient } = require("../../src/mcp/client");
const { createMcpServer } = require("../../src/mcp/server");

// Helper to create a temporary 16kHz test tone WAV
function createTestWav(filePath) {
  const sampleRate = 16000;
  const numSamples = sampleRate; // 1 second
  const byteRate = sampleRate * 2;
  const blockAlign = 2;
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);

  // fmt chunk
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16); // subchunk1 size
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34); // 16-bit

  // data chunk
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);

  // 440 Hz tone
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 10000);
    buffer.writeInt16LE(val, 44 + i * 2);
  }

  fs.writeFileSync(filePath, buffer);
  return filePath;
}

test("Audio detector correctly discriminates voice notes and audio from other media", () => {
  // Voice note
  const vnMsg = {
    id: "vn_1",
    hasMedia: true,
    type: "ptt",
    mimetype: "audio/ogg; codecs=opus",
  };
  assert.equal(isAudioMessage(vnMsg), true);
  assert.equal(isVoiceNote(vnMsg), true);
  const vnInfo = extractAudioInfo(vnMsg);
  assert.equal(vnInfo.isVoiceNote, true);
  assert.ok(vnInfo.mimetype.includes("audio/ogg"));

  // Audio attachment (mp3)
  const audioMsg = {
    id: "audio_1",
    hasMedia: true,
    type: "audio",
    mimetype: "audio/mp3",
    filename: "sample.mp3",
    duration: 15,
  };
  assert.equal(isAudioMessage(audioMsg), true);
  assert.equal(isVoiceNote(audioMsg), false);
  const audioInfo = extractAudioInfo(audioMsg);
  assert.equal(audioInfo.isVoiceNote, false);
  assert.equal(audioInfo.mimetype, "audio/mp3");
  assert.equal(audioInfo.duration, 15);

  // Images must be rejected
  const imgMsg = {
    id: "img_1",
    hasMedia: true,
    type: "image",
    mimetype: "image/jpeg",
  };
  assert.equal(isAudioMessage(imgMsg), false);
  assert.equal(isVoiceNote(imgMsg), false);

  // Documents must be rejected
  const docMsg = {
    id: "doc_1",
    hasMedia: true,
    type: "document",
    mimetype: "application/pdf",
  };
  assert.equal(isAudioMessage(docMsg), false);

  // Videos must be rejected
  const videoMsg = {
    id: "vid_1",
    hasMedia: true,
    type: "video",
    mimetype: "video/mp4",
  };
  assert.equal(isAudioMessage(videoMsg), false);

  // Plain text chat must be rejected
  const chatMsg = {
    id: "chat_1",
    hasMedia: false,
    type: "chat",
    body: "Hello",
  };
  assert.equal(isAudioMessage(chatMsg), false);
});

test("TranscriptionStore enforces secure permissions, atomic writes, and CRUD", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcription-store-test-"));
  try {
    const store = new TranscriptionStore({ dataDir: tmpDir });
    store.load();

    // Verify directory permissions 0700
    const dirStat = fs.statSync(store.dataDir);
    assert.equal(dirStat.mode & 0o777, 0o700);

    // Save a new record
    const record = store.saveTranscript({
      messageId: "msg_stt_1",
      chatId: "15551234567@c.us",
      sender: "15551234567",
      status: TRANSCRIPTION_STATUS.PENDING,
      audioPath: "/tmp/sample.ogg",
    });

    assert.equal(record.messageId, "msg_stt_1");
    assert.equal(record.status, TRANSCRIPTION_STATUS.PENDING);
    assert.ok(record.createdAt);

    // Verify file permissions 0600
    const fileStat = fs.statSync(store.filePath);
    assert.equal(fileStat.mode & 0o777, 0o600);

    // Read record
    const fetched = store.getTranscript("msg_stt_1");
    assert.equal(fetched.messageId, "msg_stt_1");
    assert.equal(fetched.status, TRANSCRIPTION_STATUS.PENDING);

    // Update record
    const updated = store.updateTranscript("msg_stt_1", {
      status: TRANSCRIPTION_STATUS.COMPLETED,
      text: "ہیلو، یہ ایک ٹیسٹ ہے۔", // Urdu text
      language: "ur",
      isRtl: true,
      duration: 3.5,
      processingTimeMs: 1200,
    });
    assert.equal(updated.status, TRANSCRIPTION_STATUS.COMPLETED);
    assert.equal(updated.text, "ہیلو، یہ ایک ٹیسٹ ہے۔");
    assert.equal(updated.isRtl, true);
    assert.equal(updated.language, "ur");

    // List records
    const listRes = store.listTranscripts({ status: TRANSCRIPTION_STATUS.COMPLETED });
    assert.equal(listRes.total, 1);
    assert.equal(listRes.transcripts[0].messageId, "msg_stt_1");

    // Statistics
    const stats = store.getStats();
    assert.equal(stats.total, 1);
    assert.equal(stats.completed, 1);
    assert.equal(stats.pending, 0);

    // Recovery test for stuck jobs
    store.saveTranscript({
      messageId: "msg_stuck_1",
      status: TRANSCRIPTION_STATUS.PROCESSING,
    });
    const stuckStats = store.getStats();
    assert.equal(stuckStats.processing, 1);

    const recovered = store.resetStuckJobs();
    assert.equal(recovered, 1);

    const afterRecovery = store.getTranscript("msg_stuck_1");
    assert.equal(afterRecovery.status, TRANSCRIPTION_STATUS.PENDING);

    // Delete record
    const delRes = store.deleteTranscript("msg_stt_1");
    assert.equal(delRes, true);
    assert.equal(store.getTranscript("msg_stt_1"), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TranscriptionRunner verifies model availability and transcribes audio", async (t) => {
  const runner = new TranscriptionRunner();
  t.after(() => runner.shutdown());

  // 1. Check model status
  const modelStatus = await runner.checkModelStatus();
  assert.equal(modelStatus.ok, true);
  if (!modelStatus.available) {
    t.skip(`Transcription model is not cached locally: ${modelStatus.modelRepo || modelStatus.model_repo}`);
    return;
  }
  assert.equal(modelStatus.available, true);
  assert.ok(modelStatus.resolved_path);

  // 2. Transcribe real audio file
  const tmpWav = path.join(os.tmpdir(), `test_${Date.now()}.wav`);
  createTestWav(tmpWav);
  t.after(() => {
    try { fs.unlinkSync(tmpWav); } catch (_) {}
  });

  let result;
  try {
    result = await runner.transcribe(tmpWav);
  } catch (error) {
    const runtimeUnavailable =
      error.code === "MODEL_NOT_FOUND" ||
      /model weights not found|No module named ['\"](?:faster_whisper|ctranslate2)/i.test(
        error.message
      );
    if (runtimeUnavailable) {
      t.skip(`Whisper runtime or model is unavailable: ${error.message}`);
      return;
    }
    throw error;
  }
  assert.equal(result.ok, true);
  assert.equal(typeof result.text, "string");
  assert.equal(typeof result.language, "string");
  assert.equal(result.model, DEFAULT_TRANSCRIPTION_CONFIG.model);
  assert.ok(result.duration >= 0);
  assert.ok(result.processingTime >= 0);

  // 3. Error handling on non-existent file
  await assert.rejects(
    async () => runner.transcribe("/nonexistent/path/to/missing.wav"),
    /Audio file not found|not exist/i
  );
});

test("TranscriptionManager queues jobs sequentially and respects concurrency limit", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcription-mgr-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Create dummy audio files
  const audioFile1 = path.join(tmpDir, "note1.wav");
  const audioFile2 = path.join(tmpDir, "note2.wav");
  createTestWav(audioFile1);
  createTestWav(audioFile2);

  // Mock runner that processes with simulated latency
  let activeWorkers = 0;
  let maxObservedActive = 0;
  const mockRunner = {
    checkModelStatus: async () => ({ ok: true, available: true }),
    transcribe: async (filePath) => {
      activeWorkers++;
      maxObservedActive = Math.max(maxObservedActive, activeWorkers);
      await new Promise((r) => setTimeout(r, 60));
      activeWorkers--;
      return {
        ok: true,
        text: "Transcribed note",
        language: "en",
        isUrdu: false,
        duration: 1.0,
        processingTime: 0.06,
        segments: [],
      };
    },
    shutdown: () => {},
  };

  const completedEvents = [];
  const manager = new TranscriptionManager({
    dataDir: tmpDir,
    runner: mockRunner,
    config: { enabled: true, maxConcurrent: 1 },
    account: { number: "15551234567" },
  });

  manager.on("completed", (item) => {
    completedEvents.push(item);
  });

  manager.start();
  t.after(() => manager.stop());

  // Enqueue job 1
  const job1 = manager.enqueue({
    id: "msg_queue_1",
    chatId: "15559876543@c.us",
    from: "15559876543@c.us",
    hasMedia: true,
    type: "ptt",
    mimetype: "audio/ogg",
    audioPath: audioFile1,
  });

  // Enqueue job 2
  const job2 = manager.enqueue({
    id: "msg_queue_2",
    chatId: "15559876543@c.us",
    from: "15559876543@c.us",
    hasMedia: true,
    type: "ptt",
    mimetype: "audio/ogg",
    audioPath: audioFile2,
  });

  assert.ok(job1);
  assert.ok(job2);

  // Deduplication check: re-enqueuing job 1 should return existing record
  const dupJob = manager.enqueue({
    id: "msg_queue_1",
    chatId: "15559876543@c.us",
    hasMedia: true,
    type: "ptt",
  });
  assert.equal(dupJob.messageId, "msg_queue_1");

  // Wait for processing to finish
  const start = Date.now();
  while (completedEvents.length < 2 && Date.now() - start < 5000) {
    await new Promise((r) => setTimeout(r, 50));
  }

  assert.equal(completedEvents.length, 2);
  assert.equal(maxObservedActive, 1, "Concurrency must never exceed 1 worker at a time");

  // Verify store state
  const t1 = manager.getTranscript("msg_queue_1");
  const t2 = manager.getTranscript("msg_queue_2");
  assert.equal(t1.status, TRANSCRIPTION_STATUS.COMPLETED);
  assert.equal(t2.status, TRANSCRIPTION_STATUS.COMPLETED);
  assert.equal(t1.text, "Transcribed note");
});

test("DaemonServer handles /transcription REST endpoints correctly", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-transcription-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockService = {
    state: "ready",
    account: { number: "15551234567" },
    subscribe: () => () => {},
  };

  const server = new DaemonServer({
    service: mockService,
    token: "test-transcription-token",
    transcriptionDataDir: tmpDir,
  });

  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const token = "test-transcription-token";

  // Helper HTTP request function
  async function api(pathName, method = "GET", body = null) {
    return new Promise((resolve, reject) => {
      const url = new URL(pathName, base);
      const req = http.request(
        url,
        {
          method,
          headers: {
            "x-wa-token": token,
            ...(body ? { "content-type": "application/json" } : {}),
          },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode, data: JSON.parse(data) });
            } catch (_) {
              resolve({ status: res.statusCode, raw: data });
            }
          });
        }
      );
      req.on("error", reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  // 1. GET /transcription/status
  const statusRes = await api("/transcription/status");
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.ok, true);
  assert.equal(statusRes.data.enabled, true);
  assert.equal(statusRes.data.model, DEFAULT_TRANSCRIPTION_CONFIG.model);

  // 2. GET /transcription/list (initially empty)
  const listRes = await api("/transcription/list");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.ok, true);
  assert.deepEqual(listRes.data.transcripts, []);

  // 3. Insert a record directly via manager store for testing show & retry
  const mgr = server.getTranscriptionManager();
  mgr.store.saveTranscript({
    messageId: "msg_rest_1",
    chatId: "15551234567@c.us",
    status: TRANSCRIPTION_STATUS.FAILED,
    error: "Mock failure for test",
  });

  // 4. GET /transcription/:messageId
  const getRes = await api("/transcription/msg_rest_1");
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.ok, true);
  assert.equal(getRes.data.transcript.messageId, "msg_rest_1");
  assert.equal(getRes.data.transcript.status, TRANSCRIPTION_STATUS.FAILED);

  // 5. POST /transcription/retry
  const retryRes = await api("/transcription/retry", "POST", { messageId: "msg_rest_1" });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.data.ok, true);
  assert.equal(retryRes.data.transcript.status, TRANSCRIPTION_STATUS.PENDING);

  // 6. GET /transcription/unknown (404 check)
  const notFoundRes = await api("/transcription/nonexistent_id");
  assert.equal(notFoundRes.status, 404);
});

test("MCP Server whatsapp_get_transcript tool retrieves transcripts and enriches media info", async () => {
  const mockClient = {
    getTranscript: async (messageId) => {
      if (messageId === "missing") {
        throw new Error("Transcript not found");
      }
      return {
        ok: true,
        transcript: {
          messageId,
          status: "completed",
          text: "Urdu and English speech transcribed",
          language: "ur",
          isRtl: true,
          duration: 4.2,
        },
      };
    },
    getMediaInfo: async (messageId) => ({
      ok: true,
      media: {
        messageId,
        type: "ptt",
        mimetype: "audio/ogg",
        transcript: {
          status: "completed",
          text: "Voice note transcript",
          language: "en",
        },
      },
    }),
  };

  const { server } = createMcpServer({ client: mockClient });
  const tools = server._registeredTools;

  assert.ok(tools["whatsapp_get_transcript"]);

  // Test success
  const toolRes = await tools["whatsapp_get_transcript"].handler({ message_id: "msg_123" });
  assert.equal(toolRes.isError, false);
  const data = JSON.parse(toolRes.content[0].text);
  assert.equal(data.ok, true);
  assert.equal(data.transcript.text, "Urdu and English speech transcribed");
  assert.equal(data.transcript.language, "ur");

  // Test error
  const failRes = await tools["whatsapp_get_transcript"].handler({ message_id: "missing" });
  assert.equal(failRes.isError, true);
  const failData = JSON.parse(failRes.content[0].text);
  assert.equal(failData.ok, false);
});

test("WebhookBridge dispatches message.transcribed event with transcript payload", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-transcribe-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { WebhookBridge, DeliveryQueue } = require("../../src/webhook");
  const { setEndpointSecret } = require("../../src/webhook/store");

  const queue = new DeliveryQueue({ dataDir: tmpDir });
  await queue.init();
  t.after(() => queue.shutdown());

  const bridge = new WebhookBridge({
    queue,
    dataDir: tmpDir,
    service: { subscribe: () => () => {}, account: { number: "15551234567" } },
  });
  bridge.start();
  t.after(() => bridge.stop());

  // Add an endpoint subscribed to message.transcribed
  const endpoint = bridge.store.createEndpoint(
    {
      url: "https://example.com/webhook",
      events: ["message.transcribed"],
      profile: "generic",
      secret: "test_secret_123456",
    },
    tmpDir
  );

  // Ingest transcript
  const transcriptRecord = {
    messageId: "msg_stt_webhook_1",
    chatId: "15559876543@c.us",
    sender: "15559876543@c.us",
    status: "completed",
    text: "Voice note transcript for webhook",
    language: "ur",
    isUrdu: true,
    duration: 3.5,
    timestamp: 1700000000,
  };

  bridge.ingestTranscript(transcriptRecord);
  await new Promise((r) => setTimeout(r, 60));

  // Verify delivery is queued
  const res = queue.listDeliveries({ endpointId: endpoint.id });
  assert.equal(res.total, 1);
  assert.equal(res.deliveries[0].eventType, "message.transcribed");
  assert.equal(res.deliveries[0].payload.data.text, "Voice note transcript for webhook");
  assert.equal(res.deliveries[0].payload.data.language, "ur");
});

test("TranscriptionManager formats multilingual vs single-language auto-replies correctly", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcription-multi-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const testWav = path.join(tmpDir, "test.wav");
  createTestWav(testWav);

  const sentMessages = [];
  const mockService = {
    subscribe: () => () => {},
    send: async (msg) => {
      sentMessages.push(msg);
      return { ok: true };
    },
    account: { number: "15551234567" },
  };

  const mockRunner = {
    transcribe: async (filePath, opts) => ({
      text: "اسلام علیکم Hola, ¿qué tal? Hello how are you",
      formattedText: "[UR]: اسلام علیکم\n[ES]: Hola, ¿qué tal?\n[EN]: Hello how are you",
      language: "ur",
      languages: ["ur", "es", "en"],
      isMultilingual: true,
      isUrdu: true,
      duration: 15.0,
      processingTime: 1.2,
      realTimeFactor: 0.08,
      segments: [
        { id: 1, start: 0, end: 4, language: "ur", text: "اسلام علیکم" },
        { id: 2, start: 4, end: 9, language: "es", text: "Hola, ¿qué tal?" },
        { id: 3, start: 9, end: 15, language: "en", text: "Hello how are you" },
      ],
      model: "whisper-large-v3-turbo",
      device: "cpu",
      computeType: "int8",
    }),
    checkModelStatus: async () => ({ available: true }),
    shutdown: () => {},
  };

  const store = new TranscriptionStore({ dataDir: tmpDir });
  const manager = new TranscriptionManager({
    store,
    runner: mockRunner,
    service: mockService,
    config: {
      enabled: true,
      autoReply: true,
      autoDownloadMedia: false,
    },
    account: { number: "15551234567" },
  });

  manager.start();
  t.after(() => manager.stop());

  // Enqueue multilingual audio
  const saved = manager.enqueue(
    {
      id: "multi_msg_1",
      chatId: "15559876543@c.us",
      from: "15559876543@c.us",
      type: "ptt",
      mimetype: "audio/ogg",
      hasMedia: true,
    },
    { audioPath: testWav }
  );

  assert.ok(saved);

  // Wait for processing to complete
  await new Promise((resolve) => {
    manager.on("completed", (rec) => {
      if (rec.messageId === "multi_msg_1") resolve();
    });
  });

  // Verify store record
  const record = store.getTranscript("multi_msg_1");
  assert.equal(record.status, TRANSCRIPTION_STATUS.COMPLETED);
  assert.equal(record.isMultilingual, true);
  assert.deepEqual(record.languages, ["ur", "es", "en"]);
  assert.ok(record.formattedText.includes("[UR]:"));
  assert.ok(record.formattedText.includes("[ES]:"));
  assert.ok(record.formattedText.includes("[EN]:"));

  // Verify outbound auto-reply message
  const reply = sentMessages.find((m) => m.body.includes("*Voice Note Transcript*"));
  assert.ok(reply, "Expected transcript reply to be sent");
  assert.ok(reply.body.includes("[Multilingual: UR, ES, EN]"));
  assert.ok(reply.body.includes("[UR]: اسلام علیکم"));
  assert.ok(reply.body.includes("[ES]: Hola, ¿qué tal?"));
  assert.ok(reply.body.includes("[EN]: Hello how are you"));
});

test("Voice messages defer raw webhook dispatch and send only transcribed version to agents", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-only-transcript-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const testWav = path.join(tmpDir, "voice.wav");
  createTestWav(testWav);

  const { WebhookBridge, DeliveryQueue } = require("../../src/webhook");
  const queue = new DeliveryQueue({ dataDir: tmpDir });
  await queue.init();
  t.after(() => queue.shutdown());

  const { EventEmitter } = require("events");
  const serviceEmitter = new EventEmitter();
  const mockService = {
    subscribe: (fn) => {
      serviceEmitter.on("event", fn);
      return () => serviceEmitter.off("event", fn);
    },
    account: { number: "15551234567" },
  };

  const bridge = new WebhookBridge({
    queue,
    dataDir: tmpDir,
    service: mockService,
  });
  bridge.start();
  t.after(() => bridge.stop());

  const endpoint = bridge.store.createEndpoint(
    {
      url: "https://example.com/agent-webhook",
      events: ["message.received", "media.received"],
      profile: "openbot",
      secret: "agent_secret_1234567890",
    },
    tmpDir
  );

  const mockRunner = {
    transcribe: async () => ({
      text: "Hello Milo, please check my schedule",
      formattedText: "Hello Milo, please check my schedule",
      language: "en",
      languages: ["en"],
      isMultilingual: false,
      isUrdu: false,
      duration: 2.5,
      processingTime: 0.4,
      realTimeFactor: 0.16,
      segments: [{ id: 1, start: 0, end: 2.5, language: "en", text: "Hello Milo, please check my schedule" }],
      model: "whisper-large-v3-turbo",
      device: "cpu",
      computeType: "int8",
    }),
    checkModelStatus: async () => ({ available: true }),
    shutdown: () => {},
  };

  const manager = new TranscriptionManager({
    dataDir: tmpDir,
    runner: mockRunner,
    bridge,
    service: mockService,
    config: { enabled: true, autoReply: false, autoDownloadMedia: false },
    account: { number: "15551234567" },
  });
  manager.start();
  t.after(() => manager.stop());

  // 1. Incoming voice note arrives
  const voiceEvent = {
    event: "message",
    id: "msg_voice_only_1",
    chatId: "15559876543@c.us",
    from: "15559876543@c.us",
    senderName: "Hanzla",
    type: "ptt",
    mimetype: "audio/ogg; codecs=opus",
    hasMedia: true,
    body: "",
    filePath: testWav,
    timestamp: 1700000100,
  };

  // Ingest raw event into bridge immediately -> must NOT enqueue raw message.received or media.received
  bridge.handleBroadcastEvent(voiceEvent);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(queue.listDeliveries({ endpointId: endpoint.id }).total, 0);

  // 2. Transcription completes -> only transcribed message.received is enqueued
  const completedPromise = new Promise((resolve) => {
    manager.on("completed", (rec) => {
      if (rec.messageId === "msg_voice_only_1") resolve();
    });
  });
  serviceEmitter.emit("event", voiceEvent);
  await completedPromise;
  await new Promise((r) => setTimeout(r, 40));

  const res = queue.listDeliveries({ endpointId: endpoint.id });
  assert.equal(res.total, 1);
  assert.equal(res.deliveries[0].eventType, "message.received");
  assert.equal(res.deliveries[0].payload.data.body, "Hello Milo, please check my schedule");
  assert.equal(res.deliveries[0].payload.data.hasMedia, false);
  assert.equal(res.deliveries[0].payload.data.isVoiceNote, true);

  // 3. Non-voice image still dispatches message.received and media.received immediately
  bridge.handleBroadcastEvent({
    event: "message",
    id: "msg_image_1",
    chatId: "15559876543@c.us",
    from: "15559876543@c.us",
    type: "image",
    mimetype: "image/jpeg",
    hasMedia: true,
    body: "",
    timestamp: 1700000105,
  });
  await new Promise((r) => setTimeout(r, 40));

  const afterImg = queue.listDeliveries({ endpointId: endpoint.id });
  assert.equal(afterImg.total, 3);
});

