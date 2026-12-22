import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import { readAllowedHosts } from "./server.mjs";
import { startApi } from "../test-support/api-client.mjs";

// fetch() forbids overriding Host, so these tests use node:http, which sends the header as given.
function send(baseUrl, { method = "GET", path, host, headers = {}, body }) {
  const url = new URL(baseUrl);
  return new Promise((resolveResponse, rejectResponse) => {
    const outgoing = request(
      {
        hostname: url.hostname,
        port: url.port,
        method,
        path: `${url.pathname}${path}`,
        headers: { Host: host, ...headers },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolveResponse({
            status: response.statusCode,
            headers: response.headers,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    outgoing.on("error", rejectResponse);
    outgoing.end(body);
  });
}

function sendRaw(baseUrl, rawRequest) {
  const url = new URL(baseUrl);
  return new Promise((resolveResponse, rejectResponse) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) }, () => socket.write(rawRequest));
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("error", rejectResponse);
    socket.on("close", () => resolveResponse(text));
  });
}

const staffBody = JSON.stringify({ code: "ATT-01", pin: "000000" });
const kioskStart = {
  method: "POST",
  path: "/sessions",
  headers: { "Content-Type": "application/json", "Idempotency-Key": "host-start", "X-Kiosk-Id": "kiosk-01" },
  body: "{}",
};
const staffSignIn = {
  method: "POST",
  path: "/staff/sessions",
  headers: { "Content-Type": "application/json" },
  body: staffBody,
};

test("a foreign Host gets 421 HOST_NOT_ALLOWED on health, a kiosk route and a staff route", async (t) => {
  const baseUrl = await startApi(t);
  for (const route of [{ path: "/health" }, kioskStart, staffSignIn]) {
    const response = await send(baseUrl, { ...route, host: "evil.example" });
    assert.equal(response.status, 421, route.path);
    assert.equal(response.body.error.code, "HOST_NOT_ALLOWED", route.path);
    assert.equal(response.headers["cache-control"], "no-store", route.path);
    assert.equal(response.headers["access-control-allow-origin"], undefined, route.path);
  }
});

test("the Host check runs before routing, CORS and the rate limiter", async (t) => {
  const baseUrl = await startApi(t, { rateLimit: 1, rateWindowMs: 60_000 });
  const unknownRoute = await send(baseUrl, {
    path: "/nothing-here",
    host: "evil.example",
    headers: { Origin: "http://localhost:5111" },
  });
  assert.equal(unknownRoute.status, 421);
  const preflight = await send(baseUrl, {
    method: "OPTIONS",
    path: "/sessions",
    host: "evil.example",
    headers: { Origin: "http://localhost:5111" },
  });
  assert.equal(preflight.status, 421);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal((await send(baseUrl, { path: "/health", host: "evil.example" })).status, 421);
  }
  const url = new URL(baseUrl);
  const allowed = await send(baseUrl, { path: "/health", host: `127.0.0.1:${url.port}` });
  assert.equal(allowed.status, 200, "rejected hosts do not consume the per-address rate limit");
});

test("loopback hosts are allowed on any port, in any case, with or without a port", async (t) => {
  const baseUrl = await startApi(t);
  const { port } = new URL(baseUrl);
  for (const host of [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    "LOCALHOST:9",
    "127.0.0.1",
    "localhost",
    "[::1]",
  ]) {
    assert.equal((await send(baseUrl, { path: "/health", host })).status, 200, host);
  }
});

test("malformed or missing Host headers are refused", async (t) => {
  const baseUrl = await startApi(t);
  for (const host of [
    "127.0.0.1@evil.example",
    "evil.example:80@127.0.0.1",
    "127.0.0.1/evil",
    "localhost.evil.example",
    "127.0.0.1.evil.example",
    "[::2]",
    "localhost:notaport",
    "localhost:",
  ]) {
    assert.equal((await send(baseUrl, { path: "/health", host })).status, 421, host);
  }
  const noHost = await sendRaw(baseUrl, "GET /api/v1/health HTTP/1.0\r\n\r\n");
  assert.match(noHost, /^HTTP\/1\.1 421 /);
  assert.match(noHost, /HOST_NOT_ALLOWED/);
});

test("SCANGO_ALLOWED_HOSTS names are accepted in addition to loopback", async (t) => {
  const baseUrl = await startApi(t, { allowedHosts: ["kiosk-01.store.example"] });
  assert.equal((await send(baseUrl, { path: "/health", host: "kiosk-01.store.example:5112" })).status, 200);
  assert.equal((await send(baseUrl, { path: "/health", host: "KIOSK-01.STORE.EXAMPLE" })).status, 200);
  assert.equal((await send(baseUrl, { path: "/health", host: "other.store.example" })).status, 421);
  const { port } = new URL(baseUrl);
  assert.equal((await send(baseUrl, { path: "/health", host: `127.0.0.1:${port}` })).status, 200);
});

test("the allowed host list is a validated comma list and never a wildcard", () => {
  assert.deepEqual(readAllowedHosts(undefined), []);
  assert.deepEqual(readAllowedHosts("kiosk.example, Back-Office.example ,kiosk.example"), [
    "kiosk.example",
    "back-office.example",
  ]);
  assert.deepEqual(readAllowedHosts("192.168.1.20,[fd00::1]"), ["192.168.1.20", "[fd00::1]"]);
  for (const invalid of [
    "",
    " , ",
    "*",
    "kiosk.example,*",
    "*.example",
    "kiosk.example:5112",
    "http://kiosk.example",
    "kiosk example",
    "kiosk.example/",
    "user@kiosk.example",
    "-bad.example",
  ]) {
    assert.throws(() => readAllowedHosts(invalid), /SCANGO_ALLOWED_HOSTS/, JSON.stringify(invalid));
  }
});
