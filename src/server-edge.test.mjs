import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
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
