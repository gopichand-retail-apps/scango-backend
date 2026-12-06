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
