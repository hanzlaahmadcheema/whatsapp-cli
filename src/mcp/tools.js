"use strict";

const { z } = require("zod");

function registerTools(server, client) {
  // 1. Status Tool
  server.tool(
    "whatsapp_get_status",
    "Get WhatsApp daemon connection state, linked account phone number/pushname, and readiness status.",
    {},
    async () => {
      try {
        const result = await client.getStatus();
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 2. List Chats Tool
  server.tool(
    "whatsapp_list_chats",
    "List recent WhatsApp chats with unread counts, pinned/archived status, and last message snippet.",
    {
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of chats to return (default: 50)"),
    },
    async ({ limit }) => {
      try {
        const result = await client.listChats(limit);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 3. List Contacts Tool
  server.tool(
    "whatsapp_list_contacts",
    "List WhatsApp contacts, optionally filtered by name substring.",
    {
      name: z.string().optional().describe("Optional name filter substring to search contacts"),
    },
    async ({ name }) => {
      try {
        const result = await client.listContacts(name);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 4. Chat History Tool
  server.tool(
    "whatsapp_get_chat_history",
    "Retrieve message history for a specific contact phone number, contact JID, or group JID.",
    {
      target: z
        .string()
        .describe("Recipient phone number (e.g. '15551234567'), contact JID ('...123@c.us'), or group JID ('...@g.us')"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of messages to fetch (default: 50)"),
    },
    async ({ target, limit }) => {
      try {
        const result = await client.getChatHistory(target, limit);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 5. Send Message Tool
  server.tool(
    "whatsapp_send_message",
    "Send a WhatsApp text message to a contact phone number, contact JID, group JID, or 'me'. Pass quotedMessageId to send it as a quote-reply to a specific message.",
    {
      target: z
        .string()
        .describe("Recipient phone number (e.g. '15551234567'), contact JID, group JID, or 'me'"),
      message: z.string().describe("Message text to send"),
      quotedMessageId: z
        .string()
        .optional()
        .describe("Optional serialized ID of the message to quote-reply to (e.g. 'false_15551234567@c.us_3EB0...')"),
    },
    async ({ target, message, quotedMessageId }) => {
      try {
        const result = await client.sendMessage(target, message, { quotedMessageId });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 6. Mark Seen Tool
  server.tool(
    "whatsapp_mark_seen",
    "Mark messages in a chat as read/seen.",
    {
      target: z
        .string()
        .describe("Contact phone number, contact JID, or group JID to mark as seen"),
    },
    async ({ target }) => {
      try {
        const result = await client.markSeen(target);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 6b. React to Message Tool
  server.tool(
    "whatsapp_react_to_message",
    "Send a single-emoji reaction to a specific WhatsApp message by its serialized message ID. Pass an empty string as emoji to remove the reaction.",
    {
      messageId: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID to react to (e.g. 'false_15551234567@c.us_3EB0...')"),
      emoji: z
        .string()
        .describe("A single emoji to react with (e.g. '👍'). Send an empty string to remove the reaction."),
    },
    async ({ messageId, emoji }) => {
      try {
        const result = await client.reactToMessage(messageId, emoji);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 6c. Edit Message Tool
  server.tool(
    "whatsapp_edit_message",
    "Edit the text of one of your own previously sent WhatsApp messages by its serialized message ID. Only your own text messages can be edited, within WhatsApp's edit window (1–65,000 characters).",
    {
      messageId: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID of your own sent message to edit"),
      text: z.string().describe("The new message text (1–65,000 characters)"),
    },
    async ({ messageId, text }) => {
      try {
        const result = await client.editMessage(messageId, text);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 6d. Delete Message Tool
  server.tool(
    "whatsapp_delete_message",
    "Delete a WhatsApp message by its serialized message ID. With forEveryone=true (default) it is revoked for everyone when the message is your own; deleting someone else's message always deletes for you only.",
    {
      messageId: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID to delete"),
      forEveryone: z
        .boolean()
        .optional()
        .default(true)
        .describe("Delete for everyone (default: true; only honored for your own messages)"),
    },
    async ({ messageId, forEveryone }) => {
      try {
        const result = await client.deleteMessage(messageId, { forEveryone });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 6e. Mark Single Message Seen Tool — NOT SUPPORTED by whatsapp-web.js
  // 1.34.7 (only chat-level seen exists). The tool exists so agents get
  // the documented NOT_SUPPORTED answer instead of guessing; use
  // whatsapp_mark_seen for the chat-level action.
  server.tool(
    "whatsapp_mark_message_seen",
    "Mark a single WhatsApp message read by its serialized message ID. NOT SUPPORTED by whatsapp-web.js 1.34.7 — only chat-level seen exists (use whatsapp_mark_seen). This tool always reports that limitation.",
    {
      messageId: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID to mark seen"),
    },
    async ({ messageId }) => {
      try {
        const result = await client.markMessageSeen(messageId);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 7. Recent Messages Tool (from SSE in-memory ring buffer)
  server.tool(
    "whatsapp_get_recent_messages",
    "Get recent incoming WhatsApp messages received by the daemon during this session from the in-memory ring buffer.",
    {
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum messages to return (default: 20)"),
      sinceTimestamp: z
        .number()
        .optional()
        .describe("Optional Unix timestamp to filter messages received after this timestamp"),
      chatId: z
        .string()
        .optional()
        .describe("Optional phone number or chat JID filter"),
    },
    async ({ limit, sinceTimestamp, chatId }) => {
      try {
        const result = client.getRecentMessages({ limit, sinceTimestamp, chatId });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 8. Send Image Tool
  server.tool(
    "whatsapp_send_image",
    "Send an image/photo (JPEG, PNG, WebP, GIF, BMP, SVG) to a WhatsApp contact, group, or 'me', with an optional caption.",
    {
      target: z
        .string()
        .describe("Recipient phone number (e.g. '15551234567'), contact JID, group JID, or 'me'"),
      filePath: z
        .string()
        .describe("Absolute or relative path to the image file on local filesystem"),
      caption: z
        .string()
        .optional()
        .describe("Optional caption to accompany the photo"),
    },
    async ({ target, filePath, caption }) => {
      try {
        const result = await client.sendImage(target, filePath, caption);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 9. Send Document Tool
  server.tool(
    "whatsapp_send_document",
    "Send a document or file (PDF, TXT, DOCX, ZIP, etc.) with its original filename and MIME type to a WhatsApp contact, group, or 'me', with an optional caption.",
    {
      target: z
        .string()
        .describe("Recipient phone number (e.g. '15551234567'), contact JID, group JID, or 'me'"),
      filePath: z
        .string()
        .describe("Absolute or relative path to the document file on local filesystem"),
      filename: z
        .string()
        .optional()
        .describe("Optional custom display filename for the recipient (defaults to original filename)"),
      caption: z
        .string()
        .optional()
        .describe("Optional caption to accompany the document"),
    },
    async ({ target, filePath, filename, caption }) => {
      try {
        const result = await client.sendDocument(target, filePath, { filename, caption });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 10. Get Recent Media Tool
  server.tool(
    "whatsapp_get_recent_media",
    "List recently received media attachments (images and documents) across conversations or for a specific chat.",
    {
      chatId: z
        .string()
        .optional()
        .describe("Optional contact phone number (e.g. '15551234567'), contact JID (@c.us), or group JID (@g.us) to filter by"),
      type: z
        .enum(["all", "image", "document"])
        .optional()
        .default("all")
        .describe("Filter media by type: 'image', 'document', or 'all' (default: 'all')"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(20)
        .describe("Maximum number of media items to return (default: 20)"),
      sinceTimestamp: z
        .number()
        .optional()
        .describe("Filter media received after this Unix timestamp in seconds"),
    },
    async ({ chatId, type, limit, sinceTimestamp }) => {
      try {
        const result = await client.getRecentMedia({ chatId, type, limit, sinceTimestamp });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 11. Download Media Tool
  server.tool(
    "whatsapp_download_media",
    "Download an incoming image or document attachment from WhatsApp by message ID, saving it locally to disk.",
    {
      messageId: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID containing the media attachment (e.g. 'false_15551234567@c.us_3EB0...')"),
      outputDir: z
        .string()
        .optional()
        .describe("Optional custom directory path to save the downloaded file to (defaults to .data/media)"),
      filename: z
        .string()
        .optional()
        .describe("Optional custom filename to save the attachment as (preserves extension)"),
    },
    async ({ messageId, outputDir, filename }) => {
      try {
        const result = await client.downloadMedia(messageId, { outputDir, filename });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 12. Get Media Info Tool
  server.tool(
    "whatsapp_get_media_info",
    "Retrieve metadata for an incoming WhatsApp media attachment (mimetype, filename, size, caption, downloaded status) without downloading file content.",
    {
      messageId: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID to inspect"),
    },
    async ({ messageId }) => {
      try {
        const result = await client.getMediaInfo(messageId);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 13. Unified Search Tool
  server.tool(
    "whatsapp_search",
    "Unified search across messages, incoming media attachments, contacts, and chats with relevance ranking and natural-language date filtering.",
    {
      query: z
        .string()
        .optional()
        .describe("Keywords or name to search across message text, filenames, captions, senders, and chat titles"),
      scope: z
        .enum(["all", "messages", "media", "contacts", "chats"])
        .optional()
        .describe("Search scope: 'all' (default), 'messages', 'media', 'contacts', or 'chats'"),
      chatId: z
        .string()
        .optional()
        .describe("Optional target chat phone number, contact JID, or group JID to constrain search"),
      sender: z
        .string()
        .optional()
        .describe("Optional sender name, contact phone number, or JID filter"),
      type: z
        .enum(["all", "chat", "text", "image", "document", "doc", "video", "audio"])
        .optional()
        .describe("Message or media type filter (default: 'all')"),
      since: z
        .string()
        .optional()
        .describe("Start date or natural-language expression ('yesterday', 'last Tuesday', '3 days ago', 'YYYY-MM-DD', or range 'date1..date2') in Asia/Karachi timezone"),
      until: z
        .string()
        .optional()
        .describe("End date or natural-language expression ('today', 'yesterday', 'YYYY-MM-DD')"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum number of results to return (default: 20, max: 100)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Pagination offset (default: 0)"),
    },
    async (params) => {
      try {
        const result = await client.search(params);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 14. Get Transcript Tool
  server.tool(
    "whatsapp_get_transcript",
    "Retrieve the Whisper speech-to-text transcription for an incoming audio message or voice note by message ID.",
    {
      message_id: z
        .string()
        .min(5)
        .describe("The serialized WhatsApp message ID of the voice note or audio message"),
    },
    async ({ message_id }) => {
      try {
        const result = await client.getTranscript(message_id);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: { message: err.message } }, null, 2),
            },
          ],
          isError: true,
        };
      }
    }
  );
}

module.exports = { registerTools };
