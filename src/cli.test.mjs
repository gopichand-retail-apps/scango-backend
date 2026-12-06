import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";

async function spawnCliApi(t, { ipc }) {
  const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: "0",
      SCANGO_DB_PATH: ":memory:",
      SCANGO_E2E_FRONTEND_ORIGIN: "http://127.0.0.1:5113",
    },
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });

  await new Promise((resolveStarted, rejectStarted) => {
    const timeout = setTimeout(() => rejectStarted(new Error("The isolated API did not start.")), 5_000);
    child.stdout.on("data", (chunk) => {
      if (!String(chunk).includes('"eventName":"service.started"')) return;
      clearTimeout(timeout);
      resolveStarted();
    });
    child.once("error", rejectStarted);
    child.once("exit", (code) => {
      if (code !== 0) rejectStarted(new Error(`The isolated API exited before startup: ${output}`));
    });
  });
  return child;
}

test("CLI startup and graceful shutdown on an IPC shutdown message use an ephemeral port and in-memory SQLite", async (t) => {
  const child = await spawnCliApi(t, { ipc: true });
  const exit = once(child, "exit");
  child.send({ type: "shutdown" });
  const [code] = await exit;
  assert.equal(code, 0);
});

test("an unrelated IPC message does not stop the API", async (t) => {
  const child = await spawnCliApi(t, { ipc: true });
  child.send({ type: "ping" });
  child.send("shutdown");
  child.send(null);
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  assert.equal(child.exitCode, null, "only the exact {type:'shutdown'} message stops the API");

  const exit = once(child, "exit");
  child.send({ type: "shutdown" });
  assert.equal((await exit)[0], 0);
});

test(
  "CLI graceful shutdown on SIGTERM exits 0 (POSIX only)",
  { skip: process.platform === "win32" ? "SIGTERM cannot be handled gracefully on Windows" : false },
  async (t) => {
    const child = await spawnCliApi(t, { ipc: false });
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    const [code] = await exit;
    assert.equal(code, 0);
  },
);

async function runCliToExit(environment) {
  const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: "0", SCANGO_DB_PATH: ":memory:", ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => child.kill(), 10_000);
  const [code] = await once(child, "exit");
  clearTimeout(timer);
  return { code, stdout, stderr };
}

test("startup fails fast on invalid host, origin or rate-limit settings", async () => {
  const cases = [
    ["SCANGO_ALLOWED_HOSTS", "*"],
    ["SCANGO_ALLOWED_HOSTS", "kiosk.example:5112"],
    ["SCANGO_ALLOWED_ORIGINS", "not-an-origin"],
    ["SCANGO_RATE_LIMIT_PER_MINUTE", "0"],
  ];
  for (const [name, value] of cases) {
    const result = await runCliToExit({ [name]: value });
    assert.notEqual(result.code, 0, `${name}=${value}`);
    assert.match(result.stderr, new RegExp(name), `${name}=${value}`);
    assert.equal(result.stdout.includes("service.started"), false, `${name}=${value} must not start`);
  }
});
