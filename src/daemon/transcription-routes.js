"use strict";

const { URL } = require("url");
const { ok, fail } = require("../ipc/protocol");

/**
 * Handles all REST API requests under /transcription
 */
async function handleTranscriptionRoute(server, req, res, pathname, method) {
  const manager = server.getTranscriptionManager();
  if (!manager) {
    return server.json(
      res,
      503,
      fail("NOT_READY", "Transcription service is not initialized or ready")
    );
  }

  const qs = new URL(req.url, "http://localhost").searchParams;

  // 1. GET /transcription/status - Engine, model, and queue diagnostics
  if (pathname === "/transcription/status" && method === "GET") {
    try {
      const status = await manager.getStatus();
      return server.json(res, 200, ok(status));
    } catch (err) {
      return server.json(res, 500, fail("TRANSCRIPTION_ERROR", err.message));
    }
  }

  // 2. GET /transcription/list - List transcripts with pagination and filters
  if (pathname === "/transcription/list" && method === "GET") {
    try {
      const limit = parseInt(qs.get("limit") || "50", 10);
      const offset = parseInt(qs.get("offset") || "0", 10);
      const status = qs.get("status") || null;
      const chatId = qs.get("chatId") || null;

      const result = manager.listTranscripts({ limit, offset, status, chatId });
      return server.json(res, 200, ok(result));
    } catch (err) {
      return server.json(res, 500, fail("TRANSCRIPTION_ERROR", err.message));
    }
  }

  // 3. POST /transcription/retry - Retry a failed or pending transcription
  if (pathname === "/transcription/retry" && method === "POST") {
    return server.withBody(req, res, async (body) => {
      try {
        const messageId = body?.messageId;
        if (!messageId) {
          return server.json(res, 400, fail("BAD_REQUEST", "`messageId` is required to retry."));
        }
        const updated = await manager.retry(messageId, body || {});
        return server.json(res, 200, ok({ transcript: updated }));
      } catch (err) {
        const isNotFound = err.message && err.message.includes("No transcript record");
        return server.json(res, isNotFound ? 404 : 500, fail("RETRY_ERROR", err.message));
      }
    });
  }

  // 4. POST /transcription/transcribe - Manually request transcription for a message
  if (pathname === "/transcription/transcribe" && method === "POST") {
    return server.withBody(req, res, async (body) => {
      try {
        const messageId = body?.messageId;
        if (!messageId) {
          return server.json(res, 400, fail("BAD_REQUEST", "`messageId` is required."));
        }

        // Check if message media is downloaded or fetch summary
        let summary = { messageId, chatId: body.chatId || null, hasMedia: true, type: body.type || "ptt" };
        if (server.service && typeof server.service.withClient === "function") {
          try {
            const rawMsg = await server.service.withClient("getMessageById", () =>
              server.service.client.getMessageById(messageId)
            );
            if (rawMsg) {
              summary = {
                messageId,
                id: rawMsg.id?._serialized || messageId,
                chatId: (rawMsg.id && rawMsg.id.remote) || rawMsg.from,
                from: rawMsg.from,
                hasMedia: Boolean(rawMsg.hasMedia),
                type: rawMsg.type || "ptt",
                timestamp: rawMsg.timestamp,
              };
            }
          } catch (_) {}
        }

        const enqueued = manager.enqueue(summary, { language: body.language });
        return server.json(res, 200, ok({ transcript: enqueued }));
      } catch (err) {
        return server.json(res, 500, fail("TRANSCRIBE_ERROR", err.message));
      }
    });
  }

  // 5. GET /transcription/:messageId - Retrieve specific transcript
  if (pathname.startsWith("/transcription/") && method === "GET") {
    const messageId = decodeURIComponent(pathname.slice("/transcription/".length)).trim();
    if (messageId && messageId !== "status" && messageId !== "list") {
      const transcript = manager.getTranscript(messageId);
      if (!transcript) {
        return server.json(
          res,
          404,
          fail("NOT_FOUND", `Transcript for message ID "${messageId}" was not found.`)
        );
      }
      return server.json(res, 200, ok({ transcript }));
    }
  }

  return server.json(
    res,
    404,
    fail("NOT_FOUND", `No transcription route for ${method} ${pathname}`)
  );
}

module.exports = {
  handleTranscriptionRoute,
};
