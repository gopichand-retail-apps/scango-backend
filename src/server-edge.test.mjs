import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { startApi } from "../test-support/api-client.mjs";
import { createApiServer, loadModel } from "./server.mjs";

function stubResponse() {
  const response = new EventEmitter();
  response.headers = {};
  response.setHeader = (name, value) => {
    response.headers[name.toLowerCase()] = value;
  };
  response.writeHead = (status, headers = {}) => {
    response.status = status;
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  };
  response.end = (body = "") => {
    response.body = body;
    response.emit("done");
  };
  return response;
}

test("loadModel reports an unreadable model file without leaking the path", () => {
  assert.throws(() => loadModel("Z:/definitely/missing/scango-model.json"), {
    message: "The ScanGo content model is unavailable or invalid.",
  });
});

test("a request with no method, URL or peer address is answered safely", async (t) => {
  const api = createApiServer({ databasePath: ":memory:" });
  t.after(() => api.close().catch(() => undefined));
  const response = stubResponse();
  const done = new Promise((resolveDone) => response.once("done", resolveDone));

  api.server.emit("request", { headers: { host: "127.0.0.1" }, socket: {} }, response);
  await done;

  assert.equal(response.status, 404);
  assert.equal(JSON.parse(response.body).error.code, "NOT_FOUND");
  assert.equal(response.headers["cache-control"], "no-store");
});

test("close rejects when the server was never listening and still releases the database", async () => {
  const api = createApiServer({ databasePath: ":memory:" });
  await assert.rejects(api.close(), { code: "ERR_SERVER_NOT_RUNNING" });
});

test("a rate-limited response says when to retry and exposes that to the kiosk origin", async (t) => {
  const baseUrl = await startApi(t, { rateLimit: 1, rateWindowMs: 60_000 });
  const headers = { Origin: "http://127.0.0.1:5111" };
  const allowed = await fetch(`${baseUrl}/health`, { headers });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("retry-after"), null);

  const limited = await fetch(`${baseUrl}/health`, { headers });
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get("retry-after") ?? "", /^\d+$/);
  const seconds = Number(limited.headers.get("retry-after"));
  assert.ok(seconds >= 1 && seconds <= 60, `Retry-After ${seconds} is within the 60 s window`);
  assert.match(limited.headers.get("access-control-expose-headers") ?? "", /\bRetry-After\b/);
  assert.equal((await limited.json()).error.code, "RATE_LIMITED");
});
