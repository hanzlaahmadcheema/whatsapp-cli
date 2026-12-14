# WhatsApp MCP Tools Reference

This document describes the original MCP tools and the additional public-API tools. The server exposes 47 tools in total: 18 established tools and 29 tools added for documented daemon API coverage.

All tools communicate locally with the background WhatsApp daemon over loopback HTTP and return structured JSON responses.

The initial sections below preserve prior reference content. `whatsapp_get_transcript` is documented in §18; the additional API tools are listed in §19–§47.

Tool index (code order in `src/mcp/tools.js`):
1. `whatsapp_get_status` · 2. `whatsapp_list_chats` · 3. `whatsapp_list_contacts` · 4. `whatsapp_get_chat_history` · 5. `whatsapp_send_message` (now with optional `quotedMessageId`) · 6. `whatsapp_mark_seen` · 7. `whatsapp_react_to_message` · 8. `whatsapp_edit_message` · 9. `whatsapp_delete_message` · 10. `whatsapp_mark_message_seen` (NOT SUPPORTED — see §17) · 11. `whatsapp_get_recent_messages` · 12. `whatsapp_send_image` · 13. `whatsapp_send_document` · 14. `whatsapp_get_recent_media` · 15. `whatsapp_download_media` · 16. `whatsapp_get_media_info` · 17. `whatsapp_search`

---

## 1. `whatsapp_get_status`

Inspects the WhatsApp daemon process, connection health, and authenticated user account.

### Input Schema
No arguments required (`{}`).

### Return Structure
```json
{
  "ok": true,
  "state": "ready",
  "account": {
    "number": "923124706501",
    "name": "User Name"
  },
  "lastError": null,
  "nodeVersion": "v20.18.0",
  "appVersion": "1.0.0"
}
```

### Possible States
- `ready`: Authenticated and ready to send/receive messages.
- `linking`: Waiting for QR code to be scanned via terminal (`wa login`).
- `initializing`: Daemon is booting Puppeteer and loading WhatsApp Web.
- `recovering`: Puppeteer frame detached or reloaded; daemon is auto-recovering.
- `logged_out`: Session was unlinked or logged out from device settings.

---

## 2. `whatsapp_list_chats`

Retrieves recent chat conversations sorted by most recent activity.

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `limit` | integer | No | `50` | `1` to `200` | Maximum number of chats to return |

### Return Structure
```json
{
  "ok": true,
  "count": 2,
  "chats": [
    {
      "id": "15551234567@c.us",
      "name": "Alice Smith",
      "isGroup": false,
      "unreadCount": 0,
      "pinned": false,
      "archived": false,
      "timestamp": 1729000000,
      "lastMessage": {
        "body": "See you tomorrow!",
        "timestamp": 1729000000,
        "fromMe": false
      }
    }
  ]
}
```

---

## 3. `whatsapp_list_contacts`

Searches saved address book contacts and known chat participants.

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `name` | string | No | `""` | Optional | Substring to filter contact names (case-insensitive) |

### Return Structure
```json
{
  "ok": true,
  "count": 1,
  "contacts": [
    {
      "id": "15551234567@c.us",
      "name": "Alice Smith",
      "pushname": "Alice",
      "number": "15551234567",
      "isMyContact": true,
      "isUser": true,
      "isGroup": false
    }
  ]
}
```

---

## 4. `whatsapp_get_chat_history`

Fetches recent message history for a specific individual contact, group, or self.

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `target` | string | **Yes** | — | Non-empty | Phone number (e.g. `15551234567`), contact JID (`...@c.us`), group JID (`...@g.us`), or `'me'` |
| `limit` | integer | No | `50` | `1` to `200` | Maximum messages to fetch |

### Return Structure
```json
{
  "ok": true,
  "target": "15551234567@c.us",
  "count": 1,
  "messages": [
    {
      "id": "true_15551234567@c.us_3EB0...",
      "from": "me",
      "to": "15551234567@c.us",
      "author": null,
      "fromMe": true,
      "body": "Hello Alice!",
      "timestamp": 1729000010,
      "type": "chat",
      "ack": 2
    }
  ]
}
```

---

## 5. `whatsapp_send_message`

Sends a plain text message to a recipient. Pass `quotedMessageId` to send it as a quote-reply to a specific message (Phase 1).

### Input Schema
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | string | **Yes** | Non-empty | Recipient phone number, contact JID, group JID, or `'me'` |
| `message` | string | **Yes** | 1 to 65,000 characters | Message body text to send |
| `quotedMessageId` | string | No | Serialized message ID, e.g. `false_15551234567@c.us_3EB0...` | Optional serialized ID of the message to quote-reply to. The daemon validates it up front: a malformed or unknown id fails with `INVALID_QUOTED_MESSAGE` and nothing is sent (whatsapp-web.js would otherwise silently send a plain message). |

### Return Structure
```json
{
  "ok": true,
  "messageId": "true_15551234567@c.us_3EB0C1A...",
  "to": "15551234567@c.us",
  "quotedMessageId": "false_15551234567@c.us_3EB0...",
  "timestamp": 1729000020
}
```

`quotedMessageId` is `null` in the return when no quote was requested.

---

## 6. `whatsapp_send_image`

Sends a photo or image file with an optional caption.

### Input Schema
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | string | **Yes** | Non-empty | Recipient phone number, contact JID, group JID, or `'me'` |
| `filePath` | string | **Yes** | Valid regular file, <= 16 MB | Absolute or relative path to image file |
| `caption` | string | No | Optional text | Caption to accompany the image |

### Supported Image Formats
- JPEG (`.jpg`, `.jpeg`) — `image/jpeg`
- PNG (`.png`) — `image/png`
- WebP (`.webp`) — `image/webp`
- GIF (`.gif`) — `image/gif`
- BMP (`.bmp`) — `image/bmp`
- SVG (`.svg`) — `image/svg+xml`
- TIFF (`.tif`, `.tiff`) — `image/tiff`
- Icon (`.ico`) — `image/x-icon`

### Return Structure
```json
{
  "ok": true,
  "messageId": "true_15551234567@c.us_3EB0C1B...",
  "to": "15551234567@c.us",
  "filename": "chart.png",
  "mimetype": "image/png",
  "timestamp": 1729000030
}
```

---

## 7. `whatsapp_send_document`

Sends any file or document as a native WhatsApp attachment with original filename and MIME type.

### Input Schema
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `target` | string | **Yes** | Non-empty | Recipient phone number, contact JID, group JID, or `'me'` |
| `filePath` | string | **Yes** | Valid regular file, <= 100 MB | Absolute or relative path to document file |
| `filename` | string | No | Custom string | Optional display filename for recipient (defaults to original filename) |
| `caption` | string | No | Optional text | Optional caption |

### Return Structure
```json
{
  "ok": true,
  "messageId": "true_15551234567@c.us_3EB0C1C...",
  "to": "15551234567@c.us",
  "filename": "Q3_Financial_Report.pdf",
  "mimetype": "application/pdf",
  "timestamp": 1729000040
}
```

---

## 8. `whatsapp_mark_seen`

Marks messages in a given chat conversation as read/seen.

### Input Schema
| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `target` | string | **Yes** | Recipient phone number, contact JID, or group JID to mark as read |

### Return Structure
```json
{
  "ok": true,
  "chatId": "15551234567@c.us"
}
```

---

## 9. `whatsapp_get_recent_messages`

Queries recent incoming WhatsApp messages cached in the daemon's in-memory ring buffer (up to 100 messages) received via Server-Sent Events (SSE).

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `limit` | integer | No | `20` | `1` to `100` | Maximum messages to return |
| `sinceTimestamp` | number | No | `null` | Unix timestamp | Only return messages received strictly after this timestamp |
| `chatId` | string | No | `null` | Optional target | Filter messages by contact number or chat JID |

### Return Structure
```json
{
  "ok": true,
  "bufferedTotal": 5,
  "count": 1,
  "messages": [
    {
      "id": "false_15551234567@c.us_3EB0...",
      "chatId": "15551234567@c.us",
      "from": "15551234567@c.us",
      "to": "923124706501@c.us",
      "fromMe": false,
      "author": null,
      "body": "Can you send the updated deck?",
      "timestamp": 1729000050
    }
  ]
}
```

---

## 10. `whatsapp_get_recent_media`

Retrieves recently received media attachments (images and documents) across conversations or filtered by a specific contact.

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `chatId` | string | No | `null` | Phone number or JID | Filter media by contact number, `@c.us` JID, or group `@g.us` JID |
| `type` | string | No | `"all"` | `"all"`, `"image"`, `"document"` | Media type filter |
| `limit` | integer | No | `20` | `1` to `100` | Maximum number of media items to return |
| `sinceTimestamp` | number | No | `null` | Unix timestamp | Return media received after this timestamp in seconds |

### Return Structure
```json
{
  "ok": true,
  "count": 2,
  "media": [
    {
      "messageId": "false_15551234567@c.us_3EB0ABC123",
      "chatId": "15551234567@c.us",
      "from": "15551234567@c.us",
      "fromMe": false,
      "author": null,
      "timestamp": 1729000100,
      "type": "image",
      "mimetype": "image/jpeg",
      "filename": "photo.jpg",
      "caption": "Latest whiteboard notes",
      "filesize": 254100,
      "downloaded": true,
      "filePath": "/path/to/whatsapp-cli/.data/media/false_15551234567_c_us_3EB0ABC123_photo.jpg"
    }
  ]
}
```

---

## 11. `whatsapp_download_media`

Downloads an incoming media attachment from WhatsApp using its unique message ID, saving it locally to disk.

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `messageId` | string | Yes | — | Min 5 chars | Serialized WhatsApp message ID containing media |
| `outputDir` | string | No | `.data/media` | Valid directory path | Optional custom directory to save attachment into |
| `filename` | string | No | Original name | Sanitized string | Optional custom filename override |

### Return Structure
```json
{
  "ok": true,
  "messageId": "false_15551234567@c.us_3EB0ABC123",
  "filePath": "/path/to/whatsapp-cli/.data/media/false_15551234567_c_us_3EB0ABC123_photo.jpg",
  "filename": "photo.jpg",
  "mimetype": "image/jpeg",
  "size": 254100,
  "caption": "Latest whiteboard notes",
  "cached": false
}
```

---

## 12. `whatsapp_get_media_info`

Retrieves attachment metadata for a WhatsApp message without downloading the full payload to disk.

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `messageId` | string | Yes | — | Min 5 chars | Serialized WhatsApp message ID to inspect |

### Return Structure
```json
{
  "ok": true,
  "media": {
    "messageId": "false_15551234567@c.us_3EB0DOC999",
    "chatId": "15551234567@c.us",
    "from": "15551234567@c.us",
    "type": "document",
    "mimetype": "application/pdf",
    "filename": "Proposal_Final.pdf",
    "filesize": 1048576,
    "caption": "Attached proposal",
    "timestamp": 1729000150,
    "downloaded": false,
    "filePath": null
  }
}
```

---

## 13. `whatsapp_search`

Unified search across messages, incoming media attachments, contacts, and chats, with relevance ranking and natural-language date filtering. (Registered in `src/mcp/tools.js`; previously undocumented — it was the 13th tool in code while this file listed 12.)

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `query` | string | No | `null` | Optional | Keywords or a name to search across message text, filenames, captions, senders, and chat titles |
| `scope` | string | No | `"all"` | `"all"`, `"messages"`, `"media"`, `"contacts"`, `"chats"` | Search scope |
| `chatId` | string | No | `null` | Phone number, contact JID, or group JID | Constrain the search to one chat |
| `sender` | string | No | `null` | Name, phone number, or JID | Sender filter |
| `type` | string | No | `"all"` | `"all"`, `"chat"`, `"text"`, `"image"`, `"document"`, `"doc"`, `"video"`, `"audio"` | Message or media type filter |
| `since` | string | No | `null` | Natural-language date, e.g. `"yesterday"`, `"last Tuesday"`, `"3 days ago"`, `"YYYY-MM-DD"`, or a range `"date1..date2"` | Start date, interpreted in the Asia/Karachi timezone |
| `until` | string | No | `null` | Natural-language date, e.g. `"today"`, `"yesterday"`, `"YYYY-MM-DD"` | End date |
| `limit` | integer | No | `20` | `1` to `100` | Maximum number of results to return |
| `offset` | integer | No | `0` | `>= 0` | Pagination offset |

### Return Structure
Returns the daemon `GET /search` result unchanged (JSON): `{ok: true, ...}` with relevance-ranked results for the requested scope. On failure the tool returns `{ok: false, error: {message: "Search failed: ..."}}` with `isError: true`.

---

## 14. `whatsapp_react_to_message`

Sends a single-emoji reaction to a specific WhatsApp message by its serialized message ID. (Phase 1.)

### Input Schema
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `messageId` | string | **Yes** | Min 5 chars | Serialized WhatsApp message ID to react to (e.g. `false_15551234567@c.us_3EB0...`) |
| `emoji` | string | **Yes** | A single emoji, or `""` | A single emoji to react with (e.g. `"👍"`). Send an empty string to remove the reaction. |

### Return Structure
```json
{
  "ok": true,
  "messageId": "false_15551234567@c.us_3EB0...",
  "emoji": "👍",
  "removed": false
}
```

`removed` is `true` when the reaction was removed with an empty emoji. Errors: `INVALID_REACTION` when `emoji` is not a single emoji, `NOT_FOUND` when the message id is unknown, `NOT_SUPPORTED` when this whatsapp-web.js build has no reaction support, `REACT_FAILED` on a send failure.

---

## 15. `whatsapp_edit_message`

Edits the text of one of your own previously sent WhatsApp messages by its serialized message ID. (Phase 1.)

### Input Schema
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `messageId` | string | **Yes** | Min 5 chars | Serialized WhatsApp message ID of your own sent message to edit |
| `text` | string | **Yes** | 1 to 65,000 characters, non-empty | The new message text |

### Return Structure
```json
{
  "ok": true,
  "messageId": "false_15551234567@c.us_3EB0...",
  "text": "Corrected text",
  "editedMessageId": "false_15551234567@c.us_3EB0...",
  "timestamp": 1729000020
}
```

Only your own text messages can be edited, within WhatsApp's edit window. If the message is not editable (someone else's message, or outside the window), the daemon returns `409 NOT_SUPPORTED` — "Message cannot be edited (only your own text messages can be edited, within WhatsApp's edit window)." Other errors: `NOT_FOUND` for an unknown id, `EDIT_FAILED` on a send failure.

---

## 16. `whatsapp_delete_message`

Deletes a WhatsApp message by its serialized message ID. (Phase 1.)

### Input Schema
| Field | Type | Required | Default | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `messageId` | string | **Yes** | — | Min 5 chars | Serialized WhatsApp message ID to delete |
| `forEveryone` | boolean | No | `true` | Boolean | Delete for everyone. Only honored for your own messages — deleting someone else's message always deletes for you only, and `deletedForEveryone` is never guessed. |

### Return Structure
```json
{
  "ok": true,
  "messageId": "false_15551234567@c.us_3EB0...",
  "deletedForEveryone": true
}
```

Errors: `NOT_FOUND` for an unknown id, `NOT_SUPPORTED` when this whatsapp-web.js build has no delete support, `DELETE_FAILED` on a failure.

---

## 17. `whatsapp_mark_message_seen`

Marks a single WhatsApp message read by its serialized message ID. **NOT SUPPORTED — this tool always reports the limitation; it never marks anything seen.** (Phase 1.)

### Input Schema
| Field | Type | Required | Constraints | Description |
| :--- | :--- | :--- | :--- | :--- |
| `messageId` | string | **Yes** | Min 5 chars | Serialized WhatsApp message ID to mark seen |

### Behaviour
whatsapp-web.js 1.34.7 only exposes chat-level `Client.sendSeen(chatId)` — there is no per-message seen API to call. The daemon therefore returns `409 NOT_SUPPORTED` with the message "Marking a single message seen is not supported by whatsapp-web.js 1.34.7 (only chat-level seen exists). Use POST /chat/seen to mark the whole chat read." The tool exists so agents get that documented answer instead of guessing or silently marking the whole chat seen. Use `whatsapp_mark_seen` (§8) for the chat-level action.

### Return Structure (on the NOT_SUPPORTED path)
```json
{
  "ok": false,
  "error": {
    "code": "NOT_SUPPORTED",
    "message": "Marking a single message seen is not supported by whatsapp-web.js 1.34.7 (only chat-level seen exists). Use POST /chat/seen to mark the whole chat read."
  }
}
```

---

## Common Error Codes & Handling

| Error Code / Message | Cause | Corrective Action |
| :--- | :--- | :--- |
| `WhatsApp daemon is not reachable` | Daemon process is stopped or port is not responding. | Start daemon via `wa status` or run `wa daemon` in terminal. |
| `WhatsApp daemon is not ready yet` | Daemon is in `linking` or `initializing` state. | If linking, run `wa login` in terminal and scan QR code. |
| `Cannot resolve 'me'` | Daemon is not ready or user account info is missing. | Verify daemon readiness with `whatsapp_get_status`. |
| `File not found: "<path>"` | Provided path does not exist on disk. | Verify absolute or relative path exists before calling tool. |
| `Path is not a regular file` | Path points to a directory, FIFO, or socket. | Ensure target is a normal file. |
| `File is empty (0 bytes)` | File has zero size. | Provide a non-empty media file. |
| `File size exceeds the maximum allowed limit` | Image > 16 MB or Document > 100 MB. | Compress or downscale file, or send large images as documents. |
| `not a supported image format` | Unrecognized image extension/MIME. | Send file via `whatsapp_send_document` instead. |
| `File is not readable (permission denied)` | Process user lacks read permission (`R_OK`). | Check file filesystem permissions (`chmod +r`). |
| `INVALID_REACTION` | `emoji` passed to `whatsapp_react_to_message` is not a single emoji. | Send one emoji (e.g. `"👍"`), or an empty string to remove the reaction. |
| `INVALID_QUOTED_MESSAGE` | `quotedMessageId` passed to `whatsapp_send_message` is malformed or unknown. | Check the serialized message ID; nothing was sent. |
| `NOT_SUPPORTED` (409) | The requested action is not available in whatsapp-web.js 1.34.7 — e.g. `whatsapp_mark_message_seen` (per-message seen), editing a message that is not your own / outside the edit window, or a client build without reactions/edit/delete. | Use the documented alternative (`whatsapp_mark_seen` for chat-level seen); do not retry the same call. |
| `REACT_FAILED` / `EDIT_FAILED` / `DELETE_FAILED` | The underlying whatsapp-web.js call failed. | Check the daemon state with `whatsapp_get_status` and retry once; report the message if it persists. |

## 18. `whatsapp_get_transcript`

Reads a transcript previously created by the daemon transcription feature.

| Input | Type | Required | Result |
| --- | --- | --- | --- |
| `messageId` | string | Yes | `GET /transcription/:messageId`; returns the stored transcript or the daemon's exact error. |

## 19–47. Additional public API tools

These tools pass through the existing daemon REST API. Outputs are the documented JSON response for that endpoint; API failures include the upstream `error.code` and `error.message`. They do not reimplement WhatsApp behavior.

| Tool | Inputs | Endpoint and result |
| --- | --- | --- |
| `whatsapp_get_media_stats` | none | `GET /media/stats`; cached-media storage statistics |
| `whatsapp_list_groups` | `limit?` (1–200) | `GET /groups`; group metadata list |
| `whatsapp_get_group` | exact `groupId` | `GET /groups/:id`; group metadata |
| `whatsapp_get_group_participants` | exact `groupId` | `GET /groups/:id/participants`; participant list |
| `whatsapp_add_group_participants` | `groupId`, `numbers[]` | `POST /groups/:id/add`; per-number outcomes |
| `whatsapp_remove_group_participants` | `groupId`, `numbers[]` | `POST /groups/:id/remove`; per-number outcomes |
| `whatsapp_promote_group_participants` | `groupId`, `numbers[]` | `POST /groups/:id/promote`; per-number outcomes |
| `whatsapp_demote_group_participants` | `groupId`, `numbers[]` | `POST /groups/:id/demote`; per-number outcomes |
| `whatsapp_get_message` | serialized `messageId` | `GET /messages/:id`; stored message |
| `whatsapp_replay_messages` | `since?`, exact `chatId?`, `limit?` (1–100), `offset?` | `GET /messages`; retained messages and paging |
| `whatsapp_get_delivery_status` | serialized outbound `messageId` | `GET /messages/:id/status`; delivery state |
| `whatsapp_get_poll_votes` | poll `messageId` | `GET /polls/votes`; real votes, or honest `NOT_SUPPORTED` |
| `whatsapp_get_profile` | none | `GET /profile`; account fields or upstream `NOT_SUPPORTED` |
| `whatsapp_set_profile` | optional `name`, `about` | `POST /profile`; update result or upstream `NOT_SUPPORTED` |
| `whatsapp_set_typing` | exact `chatId`, `typing` boolean | `POST /chat/:id/typing`; result or upstream error |
| `whatsapp_set_recording` | exact `chatId`, `recording` boolean | `POST /chat/:id/recording`; result or upstream error |
| `whatsapp_archive_chat` | exact `chatId`, `archived` boolean | `POST /chat/archive`; archive state |
| `whatsapp_get_queue` | `status?` | `GET /queue`; queue rows or `QUEUE_DISABLED` |
| `whatsapp_get_queue_item` | `queueId` | `GET /queue/:id`; queue item or not found |
| `whatsapp_get_media_content` | serialized media `messageId` | `GET /media/content`; image/audio content or embedded resource up to 16 MB; larger media returns `MEDIA_TOO_LARGE` |
| `whatsapp_cancel_queued_message` | `queueId` | `POST /queue/:id/cancel`; cancellation or conflict |
| `whatsapp_retry_failed_messages` | none | `POST /queue/retry-failed`; retry result |
| `whatsapp_send_audio` | `target`, local `filePath`, optional `mimetype`, `filename`, `caption` | `POST /send-audio`; message result |
| `whatsapp_send_voice_note` | `target`, local `filePath`, optional `mimetype`, `filename` | `POST /send-voice-note`; voice-note result |
| `whatsapp_send_poll` | `target`, `question`, 2–12 `options`, `allowMultiple?` | `POST /send-poll`; sent poll/message ID |
| `whatsapp_create_scoped_key` | `name`, scope (`read`/`send`/`admin`), optional `session` | `POST /keys`; key secret returned once, never log it |
| `whatsapp_list_scoped_keys` | none | `GET /keys`; metadata only, no secrets |
| `whatsapp_revoke_scoped_key` | `keyId` | `POST /keys/:id/revoke`; revoked status |
| `whatsapp_rotate_scoped_key` | `keyId` | `POST /keys/:id/rotate`; new secret returned once |

`whatsapp_send_message` also accepts `options` for numbered-choice buttons (1–3 entries) or lists (1–10 rows). The daemon sends a numbered text interaction and tracks replies; it does not claim native WhatsApp buttons or lists. `whatsapp_download_media` saves media on the MCP host and returns its local file path and metadata. An MCP client on another computer cannot open that path unless the host shares it. `whatsapp_get_media_content` returns actual bytes using MCP image/audio/resource content, capped at 16 MB. The MCP intentionally omits destructive `POST /media/clean` and admin webhook-management routes; those remain available through the CLI/API with their existing admin authorization.

Session selection is through the MCP process environment (`WA_SESSION`; default `session`), matching the daemon's `X-WA-Session` header. There is no public REST endpoint for listing/switching the CLI's local session stores, so no session-management tool is fabricated. `WA_API_KEY`, when present in the MCP process environment, is used instead of the stored default daemon token; the MCP config must not contain a literal key. Without it, the CLI uses its local daemon credential store.
