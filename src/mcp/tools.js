"use strict";

const { z } = require("zod");

function registerTools(server, client) {
  const publicTool = (name, description, schema, path, method, queryFrom, bodyFrom) => server.tool(name, description, schema, async (args) => {
    try {
      const endpoint = typeof path === "function" ? path(args) : path;
      const result = await client.callPublicApi(endpoint, method, queryFrom(args), bodyFrom(args));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false };
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code: err.code || "WHATSAPP_API_ERROR", message: err.message } }, null, 2) }], isError: true };
    }
  });

  publicTool("whatsapp_list_groups", "List WhatsApp groups from the daemon public API.", { limit: z.number().int().min(1).max(200).optional() }, "/groups", "GET", ({limit}) => limit ? {limit:String(limit)} : {}, () => undefined);
  publicTool("whatsapp_get_media_stats", "Read storage statistics for cached WhatsApp media; does not scan arbitrary folders or delete files.", {}, "/media/stats", "GET", () => ({}), () => undefined);
  publicTool("whatsapp_get_group", "Read group metadata and participants.", { groupId: z.string().min(1) }, ({groupId}) => `/groups/${encodeURIComponent(groupId)}`, "GET", () => ({}), () => undefined);
  publicTool("whatsapp_get_group_participants", "List members of one exact group JID.", { groupId: z.string().min(1) }, ({groupId}) => `/groups/${encodeURIComponent(groupId)}/participants`, "GET", () => ({}), () => undefined);
  publicTool("whatsapp_get_message", "Read one stored message by exact serialized ID.", { messageId: z.string().min(1) }, ({messageId}) => `/messages/${encodeURIComponent(messageId)}`, "GET", () => ({}), () => undefined);
  publicTool("whatsapp_replay_messages", "Read durable messages with optional since, exact chat JID, limit and offset.", { since:z.number().optional(), chatId:z.string().optional(), limit:z.number().int().min(1).max(100).optional(), offset:z.number().int().min(0).optional() }, "/messages", "GET", (a) => Object.fromEntries(Object.entries(a).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)])), () => undefined);
  publicTool("whatsapp_get_delivery_status", "Get authoritative delivery status for a serialized outbound message ID.", { messageId:z.string().min(1) }, ({messageId})=>`/messages/${encodeURIComponent(messageId)}/status`, "GET",()=>({}),()=>undefined);
  publicTool("whatsapp_get_poll_votes", "Read votes when supported by the linked WhatsApp Web session; returns NOT_SUPPORTED honestly when unavailable.", { messageId:z.string().min(1) }, "/polls/votes", "GET", ({messageId})=>({messageId}),()=>undefined);
  publicTool("whatsapp_get_profile", "Read the linked account profile. WhatsApp Web may return NOT_SUPPORTED for profile fields.", {}, "/profile", "GET",()=>({}),()=>undefined);
  publicTool("whatsapp_set_profile", "Request profile name/about update; preserves upstream NOT_SUPPORTED responses.", { name:z.string().optional(), about:z.string().optional() }, "/profile", "POST",()=>({}),a=>a);
  publicTool("whatsapp_set_typing", "Set typing state for a chat through the daemon public API.", { chatId:z.string().min(1), typing:z.boolean() }, ({chatId})=>`/chat/${encodeURIComponent(chatId)}/typing`, "POST",()=>({}),({typing})=>({typing}));
  publicTool("whatsapp_set_recording", "Set recording state for a chat through the daemon public API.", { chatId:z.string().min(1), recording:z.boolean() }, ({chatId})=>`/chat/${encodeURIComponent(chatId)}/recording`, "POST",()=>({}),({recording})=>({recording}));
  publicTool("whatsapp_get_queue", "List daemon queue items. Reports QUEUE_DISABLED when upstream queue mode is off.", { status:z.enum(["pending","queued","processing","sent","failed","all"]).optional() }, "/queue", "GET",({status})=>status?{status}: {},()=>undefined);
  publicTool("whatsapp_cancel_queued_message", "Cancel one queued message by queue ID.", { queueId:z.string().min(1) },({queueId})=>`/queue/${encodeURIComponent(queueId)}/cancel`,"POST",()=>({}),()=>({}));
  publicTool("whatsapp_retry_failed_messages", "Retry failed daemon queue messages.", {},"/queue/retry-failed","POST",()=>({}),()=>({}));
  publicTool("whatsapp_create_scoped_key", "Create a read/send/admin API key. The secret is returned once by the daemon; handle it securely.", { name:z.string().min(1), scope:z.enum(["read","send","admin"]), session:z.string().optional() },"/keys","POST",()=>({}),a=>a);
  publicTool("whatsapp_list_scoped_keys", "List API key metadata; secret key material is never returned.", {},"/keys","GET",()=>({}),()=>undefined);
  publicTool("whatsapp_get_queue_item", "Get one daemon queue item by ID.", { queueId:z.string().min(1) },({queueId})=>`/queue/${encodeURIComponent(queueId)}`,"GET",()=>({}),()=>undefined);
  publicTool("whatsapp_archive_chat", "Archive or unarchive one exact WhatsApp chat JID.", { chatId:z.string().min(1), archived:z.boolean() },"/chat/archive","POST",()=>({}),a=>({chatId:a.chatId,archived:a.archived}));
  publicTool("whatsapp_revoke_scoped_key", "Revoke one API key immediately. This cannot be undone; create a replacement key if needed.", { keyId:z.string().min(1) },({keyId})=>`/keys/${encodeURIComponent(keyId)}/revoke`,"POST",()=>({}),()=>({}));
  publicTool("whatsapp_rotate_scoped_key", "Replace a scoped API key. The new secret is returned only once; update the client environment securely.", { keyId:z.string().min(1) },({keyId})=>`/keys/${encodeURIComponent(keyId)}/rotate`,"POST",()=>({}),()=>({}));
  publicTool("whatsapp_send_audio", "Send an audio file to a WhatsApp chat. The file path is read by this CLI machine.", { target:z.string().min(1), filePath:z.string().min(1), mimetype:z.string().optional(), filename:z.string().optional(), caption:z.string().optional() },"/send-audio","POST",()=>({}),({target,filePath,mimetype,filename,caption})=>({to:target,filePath,mimetype,filename,caption}));
  publicTool("whatsapp_send_voice_note", "Send an audio file as a WhatsApp voice note. The file path is read by this CLI machine.", { target:z.string().min(1), filePath:z.string().min(1), mimetype:z.string().optional(), filename:z.string().optional() },"/send-voice-note","POST",()=>({}),({target,filePath,mimetype,filename})=>({to:target,filePath,mimetype,filename}));
  publicTool("whatsapp_send_poll", "Send a native WhatsApp poll. Vote visibility depends on the linked WhatsApp Web API support.", { target:z.string().min(1), question:z.string().min(1), options:z.array(z.string().min(1)).min(2).max(12), allowMultiple:z.boolean().optional() },"/send-poll","POST",()=>({}),({target,...body})=>({to:target,...body}));
  server.tool("whatsapp_get_media_content", "Fetch actual media bytes from the daemon and return an image, audio clip, or embedded file resource (up to 16 MB).", { messageId:z.string().min(1) }, async ({messageId}) => {
    try {
      const media = await client.getMediaContent(messageId);
      const metadata = { messageId: media.messageId, filename: media.filename, mimetype: media.mimetype, size: media.size };
      let attachment;
      if (media.mimetype.startsWith("image/")) attachment = { type: "image", data: media.data, mimeType: media.mimetype };
      else if (media.mimetype.startsWith("audio/")) attachment = { type: "audio", data: media.data, mimeType: media.mimetype };
      else attachment = { type: "resource", resource: { uri: `wa-media://${encodeURIComponent(media.messageId)}`, mimeType: media.mimetype, blob: media.data } };
      return { content: [{ type: "text", text: JSON.stringify(metadata) }, attachment], isError: false };
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({ ok:false, error:{ code:err.code || "MEDIA_DOWNLOAD_FAILED", message:err.message } }) }], isError: true };
    }
  });
  for (const action of ["add", "remove", "promote", "demote"]) {
    publicTool(`whatsapp_${action}_group_participants`, `${action} participants in one group using whatsapp-cli's public API.`, { groupId:z.string().min(1), numbers:z.array(z.string().min(1)).min(1) },({groupId})=>`/groups/${encodeURIComponent(groupId)}/${action}`,"POST",()=>({}),({numbers})=>({numbers}));
  }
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
              text: JSON.stringify({ ok: false, error: { code: err.code || "WHATSAPP_API_ERROR", message: err.message } }, null, 2),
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
      options: z.object({
        title: z.string().optional(),
        buttons: z.array(z.object({ id:z.string().min(1), label:z.string().min(1) })).min(1).max(3).optional(),
        list: z.array(z.object({ id:z.string().min(1), title:z.string().min(1), description:z.string().optional() })).min(1).max(10).optional(),
      }).optional().describe("Optional numbered-choice interaction; WhatsApp Web receives a plain numbered message and replies are emulated by whatsapp-cli."),
      quotedMessageId: z
        .string()
        .optional()
        .describe("Optional serialized ID of the message to quote-reply to (e.g. 'false_15551234567@c.us_3EB0...')"),
    },
    async ({ target, message, quotedMessageId, options }) => {
      try {
        const sendOptions = { ...(quotedMessageId ? { quotedMessageId } : {}), ...(options !== undefined ? { options } : {}) };
        const result = await client.sendMessage(target, message, sendOptions);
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
              text: JSON.stringify({ ok: false, error: { code: err.code || "WHATSAPP_API_ERROR", message: err.message } }, null, 2),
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
