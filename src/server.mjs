import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createAccessService } from "./access.service.mjs";
import { createCheckoutRepository } from "./checkout.repository.mjs";
import { APP_VERSION } from "./app-version.mjs";
import { createCheckoutService, CheckoutError } from "./checkout.service.mjs";
import { contentModelSchema } from "./content-model.schema.mjs";
import { createRouteRegistry, resolveRoute } from "./routes.mjs";

const modelPath = fileURLToPath(new URL("../../scango-frontend/public/scango-model.json", import.meta.url));
const idempotencyPattern = /^[a-zA-Z0-9._:-]{1,128}$/;
const bearerPattern = /^Bearer ([A-Za-z0-9_-]{20,128})$/;
const kioskIdPattern = /^[a-z0-9-]{1,40}$/;
const defaultAllowedOrigins = ["http://127.0.0.1:5111", "http://localhost:5111"];
// DNS-rebinding guard: the Host header must name loopback or an operator-approved name (SCANGO_ALLOWED_HOSTS).
const loopbackHostnames = new Set(["127.0.0.1", "localhost", "[::1]"]);
const hostHeaderPattern = /^(?<name>[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;
const allowedHostEntryPattern = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])$/i;
const defaultRateLimit = 160;
const defaultRateWindowMs = 60_000;

export function loadModel(sourcePath = modelPath) {
  let sourceText;
  try {
    sourceText = readFileSync(sourcePath, "utf8");
  } catch {
    throw new Error("The ScanGo content model is unavailable or invalid.");
  }
  return parseModelText(sourceText);
}

export function parseModelText(sourceText) {
  let source;
  try {
    source = JSON.parse(sourceText);
  } catch {
    throw new Error("The ScanGo content model is unavailable or invalid.");
  }
  const parsed = contentModelSchema.safeParse(source);
  if (!parsed.success) throw new Error("The ScanGo content model does not match the supported versioned contract.");
  return parsed.data;
}

class RequestError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function writeLog(entry) {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
}

function getTraceIds(request) {
  const traceParent = request.headers.traceparent ?? "";
  const match = /^\w{2}-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}$/i.exec(traceParent);
  return {
    traceId: match?.[1] ?? randomUUID().replaceAll("-", ""),
    spanId: match?.[2] ?? randomUUID().replaceAll("-", "").slice(0, 16),
  };
}

// Returns 0 when the request is allowed, otherwise the whole seconds until the current window resets (at least 1).
function createRateLimiter(maximum, windowMs) {
  const windows = new Map();
  return function retryAfterSeconds(key, now = Date.now()) {
    const current = windows.get(key);
    if (!current || now >= current.resetAt) {
      windows.set(key, { count: 1, resetAt: now + windowMs });
      return 0;
    }
    current.count += 1;
    return current.count > maximum ? Math.max(1, Math.ceil((current.resetAt - now) / 1000)) : 0;
  };
}

async function readJsonBody(request, maximumBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximumBytes) {
      throw new RequestError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds the allowed size.");
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "INVALID_JSON", "The request body must be valid JSON.");
  }
}

function parseBody(schema, body, model) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new RequestError(400, "INVALID_REQUEST", model.messages.errors.invalidRequest);
  }
  return parsed.data;
}

function requireIdempotencyKey(request, model) {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !idempotencyPattern.test(key)) {
    throw new RequestError(400, "IDEMPOTENCY_KEY_REQUIRED", model.messages.errors.invalidRequest);
  }
  return key;
}

// Adopt a well-formed client X-Request-ID so one kiosk attempt can be traced end to end.
function resolveRequestId(request) {
  const clientRequestId = request.headers["x-request-id"];
  return typeof clientRequestId === "string" && idempotencyPattern.test(clientRequestId)
    ? clientRequestId
    : randomUUID();
}

function readCredentials(request) {
  const authorization = request.headers.authorization;
  const kioskId = request.headers["x-kiosk-id"];
  return {
    bearer: typeof authorization === "string" ? (bearerPattern.exec(authorization)?.[1] ?? null) : null,
    kioskId: typeof kioskId === "string" && kioskIdPattern.test(kioskId) ? kioskId : null,
  };
}

function setResponseHeaders(request, response, allowedOrigins, model, requestId, traceId) {
  response.setHeader("X-Request-ID", requestId);
  response.setHeader("X-Trace-ID", traceId);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Vary", "Origin");
  const origin = request.headers.origin;
  if (origin && !allowedOrigins.includes(origin)) {
    throw new RequestError(403, "ORIGIN_NOT_ALLOWED", model.messages.errors.originNotAllowed);
  }
  if (!origin) return;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Idempotency-Key, Traceparent, Authorization, X-Kiosk-Id, X-Request-ID",
  );
  response.setHeader("Access-Control-Expose-Headers", "X-Request-ID, X-Trace-ID, Retry-After");
}

async function dispatchRequest(request, url, context, requestId) {
  const { routes, model, retryAfterSeconds } = context;
  const waitSeconds = retryAfterSeconds(request.socket.remoteAddress ?? "local");
  if (waitSeconds) {
    throw new RequestError(429, "RATE_LIMITED", model.messages.errors.rateLimited, {
      "Retry-After": String(waitSeconds),
    });
  }
  const resolved = resolveRoute(request.method ?? "GET", url.pathname, routes);
  if (!resolved) {
    throw new RequestError(404, "NOT_FOUND", model.messages.errors.notFound);
  }
  const { bearer, kioskId } = readCredentials(request);
  // Authorize before reading the body or replaying an idempotent result.
  if (resolved.access === "session") {
    context.access.authorizeSession({ sessionId: resolved.sessionId, bearer, kioskId, requestId });
  }
  const staff = resolved.access === "staff" ? context.access.authorizeStaff(bearer) : undefined;
  const body =
    request.method === "POST"
      ? parseBody(resolved.route.schema, await readJsonBody(request, model.data.app.maximumBodyBytes), model)
      : undefined;
  const key = resolved.route.requiresIdempotency ? requireIdempotencyKey(request, model) : undefined;
  return {
    status: resolved.route.status,
    routeTemplate: resolved.route.template,
    data: resolved.route.execute({ sessionId: resolved.sessionId, body, key, kioskId, requestId, staff }),
  };
}

function isHostAllowed(request, allowedHosts) {
  const match = hostHeaderPattern.exec(request.headers.host ?? "");
  if (!match) return false;
  const name = match.groups.name.toLowerCase();
  return loopbackHostnames.has(name) || allowedHosts.includes(name);
}

function rejectForeignHost(request, response, requestId, allowedHosts) {
  if (isHostAllowed(request, allowedHosts)) return;
  response.setHeader("X-Request-ID", requestId);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  throw new RequestError(421, "HOST_NOT_ALLOWED", "The request Host is not allowed for this API.");
}

function sendError(response, error, model, requestId) {
  const status = Number.isInteger(error.status) ? error.status : 500;
  const errorCode = error.code ?? "INTERNAL_ERROR";
  for (const [name, value] of Object.entries(error instanceof RequestError ? error.headers : {})) {
    response.setHeader(name, value);
  }
  const message =
    error instanceof CheckoutError || error instanceof RequestError ? error.message : model.messages.errors.server;
  sendJson(response, status, {
    error: { code: errorCode, message, requestId, ...(error instanceof CheckoutError ? error.details : {}) },
  });
  return { status, errorCode };
}

async function handleApiRequest(request, response, context) {
  const startedAt = performance.now();
  const requestId = resolveRequestId(request);
  const { traceId, spanId } = getTraceIds(request);
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  let status = 500;
  let errorCode;
  let routeTemplate = url.pathname;
  try {
    // First check: before CORS, routing, the rate limiter and any body read.
    rejectForeignHost(request, response, requestId, context.allowedHosts);
    setResponseHeaders(request, response, context.allowedOrigins, context.model, requestId, traceId);
    if (request.method === "OPTIONS") {
      status = 204;
      response.writeHead(status);
      response.end();
      return;
    }
    const result = await dispatchRequest(request, url, context, requestId);
    status = result.status;
    routeTemplate = result.routeTemplate;
    sendJson(response, status, { data: result.data });
  } catch (error) {
    ({ status, errorCode } = sendError(response, error, context.model, requestId));
  } finally {
    writeLog({
      level: status >= 500 ? "ERROR" : status >= 400 ? "WARN" : "INFO",
      service: "scango-api",
      environment: process.env.NODE_ENV ?? "development",
      version: APP_VERSION,
      eventName: status >= 400 ? "api.request.failed" : "api.request.completed",
      requestId,
      traceId,
      spanId,
      method: request.method,
      routeTemplate,
      status,
      durationMs: Math.round(performance.now() - startedAt),
      outcome: status < 400 ? "success" : "failure",
      ...(errorCode ? { errorCode } : {}),
    });
  }
}

export function createApiServer({
  databasePath = "data/scango.sqlite",
  model = loadModel(),
  allowedOrigins = defaultAllowedOrigins,
  allowedHosts = [],
  rateLimit = defaultRateLimit,
  rateWindowMs = defaultRateWindowMs,
  now = () => new Date(),
} = {}) {
  const repository = createCheckoutRepository({ databasePath, model });
  const service = createCheckoutService({ repository, model, now });
  const access = createAccessService({ repository, model, now });
  access.expireOverdue();
  const routes = createRouteRegistry(service, model, access);
  const retryAfterSeconds = createRateLimiter(rateLimit, rateWindowMs);
  const context = { model, routes, retryAfterSeconds, allowedOrigins, allowedHosts, access };
  const server = createServer((request, response) => handleApiRequest(request, response, context));

  return {
    server,
    close: () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => {
          repository.close();
          if (error) reject(error);
          else resolveClose();
        });
        server.closeAllConnections();
      }),
  };
}

export function addLocalE2EOrigin(allowedOrigins, origin = process.env.SCANGO_E2E_FRONTEND_ORIGIN) {
  if (!origin) return allowedOrigins;

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new Error("SCANGO_E2E_FRONTEND_ORIGIN must be an HTTP loopback origin.");
  }
  if (
    parsedOrigin.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(parsedOrigin.hostname) ||
    parsedOrigin.origin !== origin
  ) {
    throw new Error("SCANGO_E2E_FRONTEND_ORIGIN must be an HTTP loopback origin.");
  }
  return [...new Set([...allowedOrigins, origin])];
}

export function readAllowedOrigins(value = process.env.SCANGO_ALLOWED_ORIGINS) {
  if (value === undefined) return defaultAllowedOrigins;
  const origins = value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (!origins.length) throw new Error("SCANGO_ALLOWED_ORIGINS must contain at least one absolute origin.");
  for (const origin of origins) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new Error("SCANGO_ALLOWED_ORIGINS must contain only absolute HTTP(S) origins.");
    }
    if (!(parsedOrigin.protocol === "http:" || parsedOrigin.protocol === "https:") || parsedOrigin.origin !== origin) {
      throw new Error("SCANGO_ALLOWED_ORIGINS must contain only absolute HTTP(S) origins.");
    }
  }
  return [...new Set(origins)];
}

// Extra Host hostnames (no ports, no wildcards) accepted besides loopback. Unset means loopback only.
export function readAllowedHosts(value = process.env.SCANGO_ALLOWED_HOSTS) {
  if (value === undefined) return [];
  const hosts = value
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (!hosts.length) throw new Error("SCANGO_ALLOWED_HOSTS must contain at least one hostname when set.");
  for (const host of hosts) {
    if (!allowedHostEntryPattern.test(host)) {
      throw new Error("SCANGO_ALLOWED_HOSTS must be a comma list of hostnames without ports or wildcards.");
    }
  }
  return [...new Set(hosts)];
}

// Requests per minute per client address. The default stays 160; an isolated test API serving a whole browser
// suite from one loopback address may raise it. Bounded so the control cannot be switched off.
export function readRateLimit(value = process.env.SCANGO_RATE_LIMIT_PER_MINUTE) {
  if (value === undefined) return defaultRateLimit;
  const limit = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) {
    throw new Error("SCANGO_RATE_LIMIT_PER_MINUTE must be a whole number from 1 to 100000.");
  }
  return limit;
}

export function resolveServerSettings(environment = process.env) {
  return {
    databasePath: environment.SCANGO_DB_PATH ?? fileURLToPath(new URL("../data/scango.sqlite", import.meta.url)),
    port: Number(environment.PORT ?? 5112),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const settings = resolveServerSettings();
  const api = createApiServer({
    databasePath: settings.databasePath,
    model: loadModel(),
    allowedOrigins: addLocalE2EOrigin(readAllowedOrigins()),
    allowedHosts: readAllowedHosts(),
    rateLimit: readRateLimit(),
  });
  const port = settings.port;
  api.server.listen(port, "127.0.0.1", () => {
    writeLog({
      level: "INFO",
      service: "scango-api",
      version: APP_VERSION,
      eventName: "service.started",
      port,
      storage: "sqlite",
    });
  });
  const shutdown = () => api.close().finally(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Windows cannot deliver SIGTERM gracefully. A supervisor that spawned this process with an IPC channel may send
  // {"type":"shutdown"}. Production starts have no IPC channel, so nothing is registered there.
  if (process.send) {
    process.on("message", (message) => {
      if (message?.type === "shutdown") shutdown();
    });
  }
}
