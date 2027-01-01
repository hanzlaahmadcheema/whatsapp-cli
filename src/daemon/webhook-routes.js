"use strict";

const { URL } = require("url");
const { randomUUID } = require("crypto");
const { ok, fail } = require("../ipc/protocol");
const { isContactJid, isLidJid } = require("../ipc/jid");
const {
  createEndpoint,
  setupEndpoint,
  finalizeSetupEndpoint,
  rollbackSetupEndpoint,
  getEndpoint,
  listEndpoints,
  updateEndpoint,
  deleteEndpoint,
  rotateEndpointSecret,
  DeliveryQueue,
  dispatchWebhookRequest,
  generateEventId,
  addRule,
  updateRule,
  deleteRule,
  getRule,
  listRules,
  setFallback,
  getFallback,
  setEndpointRules,
  getEndpointRules,
  addBlockedContact,
  removeBlockedContact,
  listBlockedContacts,
  setBlockBots,
  loadRoutingConfig,
  validateWebhookUrl,
  normalizeProfile,
  isSenderBlocked,
} = require("../webhook");

async function guidedSetup(server, queue, body, deliver = dispatchWebhookRequest) {
  const requested = body?.sender;
  const selfChat = body?.profile === "openbot-self";
  const secret = typeof body?.secret === "string" ? body.secret.trim() : "";
  if (!secret || (!selfChat && requested !== "all" && !isContactJid(requested || ""))) {
    return fail("BAD_SETUP_INPUT", "Enter a signing secret and a phone number with its country code, or choose everyone.");
  }
  let url, profile;
  try {
    url = validateWebhookUrl(body.url).url;
    profile = normalizeProfile(selfChat ? "openbot" : body.profile);
  } catch {
    return fail("BAD_SETUP_INPUT", "Check the destination address. Paste the full HTTPS address from the receiving service.");
  }
  const exists = () => listEndpoints(queue.dataDir).some((ep) => ep.url.toLowerCase() === url.toLowerCase());
  const duplicate = () => fail("WEBHOOK_EXISTS", "That address is already set up. Use wa webhook get with the address to check it, or run wa setup webhook with a different address.");
  if (exists()) return duplicate();

  let senders = requested === "all" ? [] : [requested];
  if (selfChat) {
    if (server.service?.state !== "ready") {
      return fail("SELF_CHAT_LOGIN_REQUIRED", "Link your number first with wa setup login, then run wa setup webhook again.");
    }
    senders = await server.service.prepareSelfChat?.();
    if (!senders?.length) {
      return fail("SELF_CHAT_NOT_READY", "Could not verify your own chat and enable the reply guard. Run npm run patch in the WhatsApp CLI folder, then wa restart and wa setup webhook.");
    }
  } else if (senders.length) {
    const service = server.service;
    try {
      const [contact] = await service.withClient("find webhook sender", () =>
        service.client.getContactLidAndPhone([requested]), 10000);
      if (contact?.pn === requested && isLidJid(contact.lid)) senders.push(contact.lid);
    } catch {
      // The phone number is still usable for messages that expose it.
    }
    if (senders.some((from) => isSenderBlocked({ from }, queue.dataDir))) {
      return fail("SENDER_BLOCKED", "This sender is blocked. Run wa webhook blocked to check the block list, or choose another sender.");
    }
  }

  // Use the same delivery engine as normal webhooks, with a synthetic event.
  const eventId = generateEventId();
  const attempt = await deliver({
    url, secret, profile, eventId, deliveryId: randomUUID(),
    payload: { id: eventId, event: "webhook.test", timestamp: Math.floor(Date.now() / 1000),
      data: { message: "WhatsApp CLI setup test" } },
    options: { timeoutMs: queue.timeoutMs },
  });
  if (!attempt.success) return ok({ delivered: false, statusCode: attempt.statusCode });
  if (exists()) return duplicate();

  const endpoint = createEndpoint({
    url, profile, secret, events: selfChat ? ["message.received"] : ["*"], routing: { allowlist: senders },
  }, queue.dataDir, { guidedScope: selfChat ? "self" : senders.length ? "sender" : "all" });
  try {
    if (senders.length) {
      addRule({ endpointId: endpoint.id, contact: selfChat ? senders[0] : requested }, queue.dataDir,
        { aliases: senders.slice(1) });
    }
  } catch (error) {
    deleteEndpoint(endpoint.id, queue.dataDir);
    throw error;
  }
  return ok({ delivered: true, phoneOnly: !selfChat && senders.length === 1 });
}

function parseIfMatch(req) {
  const raw = req.headers["if-match"];
  if (raw === undefined) return { present: false, value: undefined, invalid: false };
  if (typeof raw !== "string") return { present: true, value: undefined, invalid: true };
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (!value || value === "*" || value.includes(",")) return { present: true, value: undefined, invalid: true };
  return { present: true, value, invalid: false };
}

/**
 * Handles all REST API requests under /webhooks
 */
async function handleWebhookRoute(server, req, res, pathname, method) {
  const queue = server.getWebhookQueue();

  // Helper for parsing query params
  const qs = new URL(req.url, "http://x").searchParams;

  if (pathname === "/webhooks/guided-setup" && method === "POST") {
    return server.withBody(req, res, async (body) => {
      try {
        const result = await guidedSetup(server, queue, body);
        return server.json(res, result.ok ? 200 : 400, result);
      } catch {
        return server.json(res, 500, fail("SETUP_FAILED", "Setup could not finish. Run wa webhook list to check what was saved before trying again."));
      }
    });
  }

  // 1. GET /webhooks - List endpoints
  if (pathname === "/webhooks" && method === "GET") {
    try {
      const endpoints = listEndpoints(queue.dataDir, { exposeSecret: false });
      return server.json(res, 200, ok({ count: endpoints.length, endpoints }));
    } catch (err) {
      return server.json(res, 500, fail("WEBHOOK_ERROR", err.message));
    }
  }

  // 2. POST /webhooks - Register new endpoint
  if (pathname === "/webhooks" && method === "POST") {
    return server.withBody(req, res, async (body) => {
      try {
        if (!body || !body.url) {
          return server.json(
            res,
            400,
            fail("BAD_REQUEST", "Endpoint `url` is required.")
          );
        }
        // createEndpoint validates URL and SSRF constraints
        const endpoint = createEndpoint(body, queue.dataDir);
        // Expose plaintext secret only on creation
        return server.json(res, 201, ok({ endpoint }));
      } catch (err) {
        return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
      }
    });
  }

  // Setup-specific compare-and-set upsert. Legacy POST /webhooks remains
  // intentionally unconditional for existing CLI integrations.
  if (pathname === "/webhooks/setup" && method === "POST") {
    return server.withBody(req, res, async (body) => {
      if (!body || !Object.prototype.hasOwnProperty.call(body, "expectedUpdatedAt")
          || (body.expectedUpdatedAt !== null && (typeof body.expectedUpdatedAt !== "string" || !body.expectedUpdatedAt))) {
        return server.json(res, 400, fail("BAD_REQUEST", "expectedUpdatedAt must be a version string or null."));
      }
      if (typeof body.operationId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.operationId)) {
        return server.json(res, 400, fail("BAD_REQUEST", "operationId must be a UUID."));
      }
      try {
        const { expectedUpdatedAt, operationId, ...endpointData } = body;
        const result = setupEndpoint(endpointData, expectedUpdatedAt, operationId, queue.dataDir);
        return server.json(res, 200, ok(result));
      } catch (err) {
        const status = err.code === "WEBHOOK_CONFLICT" ? 409 : 400;
        const code = err.code === "WEBHOOK_CONFLICT" ? err.code : "VALIDATION_ERROR";
        return server.json(res, status, fail(code, err.message));
      }
    });
  }

  if ((pathname === "/webhooks/setup/commit" || pathname === "/webhooks/setup/rollback") && method === "POST") {
    return server.withBody(req, res, async (body) => {
      if (!body || typeof body.operationId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.operationId)
          || typeof body.endpointId !== "string" || !body.endpointId) {
        return server.json(res, 400, fail("BAD_REQUEST", "operationId and endpointId are required."));
      }
      try {
        const result = pathname.endsWith("/commit")
          ? finalizeSetupEndpoint(body.operationId, body.endpointId, queue.dataDir)
          : rollbackSetupEndpoint(body.operationId, body.endpointId, queue.dataDir);
        return server.json(res, 200, ok(result));
      } catch (err) {
        const status = err.code === "WEBHOOK_CONFLICT" ? 409 : 400;
        const code = err.code === "WEBHOOK_CONFLICT" ? err.code : "WEBHOOK_SETUP_ERROR";
        return server.json(res, status, fail(code, err.message));
      }
    });
  }

  // 3. GET /webhooks/stats - Queue statistics
  if (pathname === "/webhooks/stats" && method === "GET") {
    try {
      const stats = queue.getStats();
      return server.json(res, 200, ok(stats));
    } catch (err) {
      return server.json(res, 500, fail("QUEUE_ERROR", err.message));
    }
  }

  // 4. POST /webhooks/clean - Prune history
  if (pathname === "/webhooks/clean" && method === "POST") {
    return server.withBody(req, res, async (body) => {
      try {
        const { maxEntries, retentionDays } = body || {};
        const options = {};
        if (maxEntries !== undefined) options.maxEntries = Number(maxEntries);
        if (retentionDays !== undefined) {
          options.retentionMs = Number(retentionDays) * 24 * 60 * 60 * 1000;
        }

        const remaining = queue.pruneHistory(options);
        const stats = queue.getStats();
        return server.json(
          res,
          200,
          ok({
            remaining,
            stats,
          })
        );
      } catch (err) {
        return server.json(res, 500, fail("CLEANUP_ERROR", err.message));
      }
    });
  }

  // 5. GET /webhooks/deliveries - Query delivery logs
  if (pathname === "/webhooks/deliveries" && method === "GET") {
    try {
      const filter = {
        endpointId: qs.get("endpointId") || undefined,
        status: qs.get("status") || undefined,
        eventType: qs.get("eventType") || undefined,
        limit: qs.get("limit") ? parseInt(qs.get("limit"), 10) : 50,
        offset: qs.get("offset") ? parseInt(qs.get("offset"), 10) : 0,
      };

      const result = queue.listDeliveries(filter);
      return server.json(res, 200, ok(result));
    } catch (err) {
      return server.json(res, 500, fail("DELIVERY_QUERY_ERROR", err.message));
    }
  }

  // 6. Match /webhooks/deliveries/:deliveryId routes
  const deliveryPrefix = "/webhooks/deliveries/";
  if (pathname.startsWith(deliveryPrefix)) {
    const rest = pathname.slice(deliveryPrefix.length);
    const [deliveryId, action] = rest.split("/");

    if (!deliveryId) {
      return server.json(res, 400, fail("BAD_REQUEST", "Missing delivery ID."));
    }

    // POST /webhooks/deliveries/:deliveryId/retry
    if (action === "retry" && method === "POST") {
      try {
        const retried = queue.retryDelivery(deliveryId);
        return server.json(res, 200, ok({ delivery: retried }));
      } catch (err) {
        const status = err.message.includes("currently in progress")
          ? 409
          : err.message.includes("not found")
          ? 404
          : 400;
        return server.json(res, status, fail("RETRY_ERROR", err.message));
      }
    }

    // GET /webhooks/deliveries/:deliveryId
    if (!action && method === "GET") {
      const delivery = queue.getDelivery(deliveryId);
      if (!delivery) {
        return server.json(
          res,
          404,
          fail("NOT_FOUND", `Delivery not found: "${deliveryId}"`)
        );
      }
      return server.json(res, 200, ok({ delivery }));
    }

    return server.json(
      res,
      404,
      fail("NOT_FOUND", `No delivery route for ${method} ${pathname}`)
    );
  }

  // 6.5. Match /webhooks/routes routes
  const routesPrefix = "/webhooks/routes";
  if (pathname === routesPrefix || pathname.startsWith(routesPrefix + "/")) {
    const subPath = pathname.slice(routesPrefix.length);

    // GET /webhooks/routes - Overview / list of all rules and config
    if ((subPath === "" || subPath === "/") && method === "GET") {
      try {
        const config = loadRoutingConfig(queue.dataDir);
        return server.json(res, 200, ok(config));
      } catch (err) {
        return server.json(res, 500, fail("ROUTING_ERROR", err.message));
      }
    }

    // POST /webhooks/routes - Add an explicit rule
    if ((subPath === "" || subPath === "/") && method === "POST") {
      return server.withBody(req, res, async (body) => {
        try {
          const rule = addRule(body || {}, queue.dataDir);
          return server.json(res, 201, ok({ rule }));
        } catch (err) {
          return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
        }
      });
    }

    // Fallback routes: /webhooks/routes/fallback
    if (subPath === "/fallback") {
      if (method === "GET") {
        try {
          const fallback = getFallback(queue.dataDir);
          return server.json(res, 200, ok({ fallback }));
        } catch (err) {
          return server.json(res, 500, fail("ROUTING_ERROR", err.message));
        }
      }
      if (method === "POST" || method === "PUT") {
        return server.withBody(req, res, async (body) => {
          try {
            const fallback = setFallback(body || {}, queue.dataDir);
            return server.json(res, 200, ok({ fallback }));
          } catch (err) {
            return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
          }
        });
      }
    }

    // Per-endpoint rules: /webhooks/routes/endpoints/:endpointId
    if (subPath.startsWith("/endpoints/")) {
      const epId = subPath.slice("/endpoints/".length);
      if (!epId) {
        return server.json(res, 400, fail("BAD_REQUEST", "Missing endpoint ID."));
      }
      if (method === "GET") {
        try {
          const rules = getEndpointRules(epId, queue.dataDir);
          return server.json(res, 200, ok({ endpointId: epId, ...rules }));
        } catch (err) {
          return server.json(res, 500, fail("ROUTING_ERROR", err.message));
        }
      }
      if (method === "POST" || method === "PUT") {
        return server.withBody(req, res, async (body) => {
          try {
            const rules = setEndpointRules(epId, body || {}, queue.dataDir);
            return server.json(res, 200, ok(rules));
          } catch (err) {
            return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
          }
        });
      }
    }

    // Blocked contacts routes: /webhooks/routes/blocked
    if (subPath === "/blocked" || subPath === "/blocked/") {
      if (method === "GET") {
        try {
          const result = listBlockedContacts(queue.dataDir);
          return server.json(res, 200, ok(result));
        } catch (err) {
          return server.json(res, 500, fail("ROUTING_ERROR", err.message));
        }
      }
      if (method === "POST") {
        return server.withBody(req, res, async (body) => {
          try {
            const contact = body?.contact;
            const contacts = body?.contacts;
            if (!contact && (!Array.isArray(contacts) || contacts.length === 0)) {
              return server.json(res, 400, fail("BAD_REQUEST", "`contact` or `contacts` is required."));
            }
            let result;
            if (Array.isArray(contacts)) {
              for (const c of contacts) {
                result = addBlockedContact(c, queue.dataDir);
              }
            } else {
              result = addBlockedContact(contact, queue.dataDir);
            }
            return server.json(res, 200, ok(result));
          } catch (err) {
            return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
          }
        });
      }
    }

    if (subPath.startsWith("/blocked/")) {
      const contactToUnblock = decodeURIComponent(subPath.slice("/blocked/".length)).trim();
      if (!contactToUnblock) {
        return server.json(res, 400, fail("BAD_REQUEST", "Contact is required."));
      }
      if (method === "DELETE") {
        try {
          const result = removeBlockedContact(contactToUnblock, queue.dataDir);
          return server.json(res, 200, ok(result));
        } catch (err) {
          return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
        }
      }
    }

    // Toggle block-bots: /webhooks/routes/block-bots
    if (subPath === "/block-bots" || subPath === "/block-bots/") {
      if (method === "GET") {
        try {
          const result = listBlockedContacts(queue.dataDir);
          return server.json(res, 200, ok({ blockBots: result.blockBots }));
        } catch (err) {
          return server.json(res, 500, fail("ROUTING_ERROR", err.message));
        }
      }
      if (method === "POST") {
        return server.withBody(req, res, async (body) => {
          try {
            const enabled = body?.enabled !== undefined ? Boolean(body.enabled) : true;
            const result = setBlockBots(enabled, queue.dataDir);
            return server.json(res, 200, ok(result));
          } catch (err) {
            return server.json(res, 400, fail("VALIDATION_ERROR", err.message));
          }
        });
      }
    }

    // Specific rule by ID: /webhooks/routes/:id
    const ruleId = subPath.slice(1);
    if (ruleId && !ruleId.includes("/")) {
      if (method === "GET") {
        const rule = getRule(ruleId, queue.dataDir);
        if (!rule) {
          return server.json(
            res,
            404,
            fail("NOT_FOUND", `Routing rule not found: "${ruleId}"`)
          );
        }
        return server.json(res, 200, ok({ rule }));
      }
      if (method === "PATCH" || method === "PUT") {
        return server.withBody(req, res, async (body) => {
          try {
            const updated = updateRule(ruleId, body || {}, queue.dataDir);
            return server.json(res, 200, ok({ rule: updated }));
          } catch (err) {
            const status = err.message.includes("not found") ? 404 : 400;
            return server.json(res, status, fail("UPDATE_ERROR", err.message));
          }
        });
      }
      if (method === "DELETE") {
        try {
          const deleted = deleteRule(ruleId, queue.dataDir);
          return server.json(res, 200, ok({ deleted: true, id: deleted.id }));
        } catch (err) {
          const status = err.message.includes("not found") ? 404 : 400;
          return server.json(res, status, fail("DELETE_ERROR", err.message));
        }
      }
    }

    return server.json(
      res,
      404,
      fail("NOT_FOUND", `No routing route for ${method} ${pathname}`)
    );
  }

  // 7. Match /webhooks/:id routes
  const idPrefix = "/webhooks/";
  if (pathname.startsWith(idPrefix)) {
    const rest = pathname.slice(idPrefix.length);
    const [id, action] = rest.split("/");

    if (!id) {
      return server.json(res, 400, fail("BAD_REQUEST", "Missing endpoint ID."));
    }

    // POST /webhooks/:id/rotate-secret
    if (action === "rotate-secret" && method === "POST") {
      try {
        const result = rotateEndpointSecret(id, queue.dataDir);
        // Returns unmasked newSecret once
        return server.json(
          res,
          200,
          ok({
            endpoint: result.endpoint,
            newSecret: result.newSecret,
          })
        );
      } catch (err) {
        const status = err.message.includes("not found") ? 404 : 400;
        return server.json(res, status, fail("ROTATION_ERROR", err.message));
      }
    }

    // POST /webhooks/:id/test
    if (action === "test" && method === "POST") {
      return server.withBody(req, res, async (body) => {
        try {
          const endpoint = getEndpoint(id, queue.dataDir, {
            exposeSecret: true,
          });
          if (!endpoint) {
            return server.json(
              res,
              404,
              fail("NOT_FOUND", `Webhook endpoint not found: "${id}"`)
            );
          }

          const eventId = generateEventId();
          const testPayload = (body && body.payload) || {
            event: "webhook.test",
            timestamp: Math.floor(Date.now() / 1000),
            data: {
              message: "WhatsApp CLI Webhook Test Event",
              endpointId: id,
              endpointName: endpoint.name,
            },
          };

          const attempt = await dispatchWebhookRequest({
            url: endpoint.url,
            payload: testPayload,
            secret: endpoint.secret,
            eventId,
            deliveryId: `del_test_${Date.now()}`,
            profile: endpoint.profile || "generic",
            options: {
              security: endpoint.security,
              timeoutMs: queue.timeoutMs,
              profile: endpoint.profile || "generic",
            },
          });

          return server.json(
            res,
            attempt.success ? 200 : 502,
            ok({
              delivered: attempt.success,
              attempt,
            })
          );
        } catch (err) {
          return server.json(
            res,
            500,
            fail("TEST_DISPATCH_ERROR", err.message)
          );
        }
      });
    }

    // GET /webhooks/:id
    if (!action && method === "GET") {
      const endpoint = getEndpoint(id, queue.dataDir, { exposeSecret: false });
      if (!endpoint) {
        return server.json(
          res,
          404,
          fail("NOT_FOUND", `Webhook endpoint not found: "${id}"`)
        );
      }
      return server.json(res, 200, ok({ endpoint }));
    }

    // PATCH /webhooks/:id or PUT /webhooks/:id
    if (!action && (method === "PATCH" || method === "PUT")) {
      return server.withBody(req, res, async (body) => {
        try {
          const ifMatch = parseIfMatch(req);
          if (ifMatch.invalid) return server.json(res, 400, fail("BAD_REQUEST", "If-Match must contain one webhook version."));
          const updated = updateEndpoint(id, body || {}, queue.dataDir, { expectedUpdatedAt: ifMatch.value });
          return server.json(res, 200, ok({ endpoint: updated }));
        } catch (err) {
          const status = err.code === "WEBHOOK_CONFLICT" ? 409 : err.message.includes("not found") ? 404 : 400;
          const code = err.code === "WEBHOOK_CONFLICT" ? err.code : "UPDATE_ERROR";
          return server.json(res, status, fail(code, err.message));
        }
      });
    }

    // DELETE /webhooks/:id
    if (!action && method === "DELETE") {
      try {
        const ifMatch = parseIfMatch(req);
        if (ifMatch.invalid) return server.json(res, 400, fail("BAD_REQUEST", "If-Match must contain one webhook version."));
        const deleted = deleteEndpoint(id, queue.dataDir, { expectedUpdatedAt: ifMatch.value });
        return server.json(res, 200, ok({ deleted: true, id: deleted.id }));
      } catch (err) {
        const status = err.code === "WEBHOOK_CONFLICT" ? 409 : err.message.includes("not found") ? 404 : 400;
        const code = err.code === "WEBHOOK_CONFLICT" ? err.code : "DELETE_ERROR";
        return server.json(res, status, fail(code, err.message));
      }
    }
  }

  // 17. POST /webhooks/recover or /webhooks/reconcile - Trigger offline message recovery
  if (
    (pathname === "/webhooks/recover" || pathname === "/webhooks/reconcile") &&
    method === "POST"
  ) {
    const bridge =
      typeof server.getWebhookBridge === "function"
        ? server.getWebhookBridge()
        : server._webhookBridge;
    if (!bridge || !bridge.recoveryCoordinator) {
      return server.json(
        res,
        503,
        fail("NOT_READY", "Webhook bridge recovery coordinator not available")
      );
    }
    try {
      const result = await bridge.recoveryCoordinator.reconcile();
      return server.json(res, 200, ok(result));
    } catch (err) {
      return server.json(res, 500, fail("RECOVERY_ERROR", err.message));
    }
  }

  // 18. GET /webhooks/recovery/status - Recovery coordinator status
  if (pathname === "/webhooks/recovery/status" && method === "GET") {
    const bridge =
      typeof server.getWebhookBridge === "function"
        ? server.getWebhookBridge()
        : server._webhookBridge;
    if (!bridge || !bridge.recoveryCoordinator) {
      return server.json(
        res,
        503,
        fail("NOT_READY", "Webhook bridge recovery coordinator not available")
      );
    }
    const status = bridge.recoveryCoordinator.getStatus();
    return server.json(res, 200, ok(status));
  }

  return server.json(
    res,
    404,
    fail("NOT_FOUND", `No webhook route for ${method} ${pathname}`)
  );
}

module.exports = {
  handleWebhookRoute,
  guidedSetup,
};
