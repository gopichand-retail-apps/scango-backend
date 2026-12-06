import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { overdueSessionsSql } from "./access.repository.mjs";
import { checkoutSchema } from "./checkout.schema.mjs";
import { createTempDatabase } from "../test-support/api-client.mjs";
import { migrate, SCHEMA_REVISION } from "./migrations.mjs";

function columns(database, table) {
  return database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => column.name);
}

test("migrate upgrades a database built from the original schema and is idempotent", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(checkoutSchema);
  database
    .prepare("INSERT INTO checkout_sessions (id, state, created_at, updated_at) VALUES (?, 'scanning', ?, ?)")
    .run("11111111-1111-4111-8111-111111111111", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z");

  migrate(database);
  migrate(database);

  const revisions = database.prepare("SELECT revision FROM schema_revision").all();
  const legacy = database.prepare("SELECT state, token_digest, version, kiosk_id FROM checkout_sessions").get();
  assert.equal(SCHEMA_REVISION, 4);
  assert.deepEqual(
    revisions.map((row) => row.revision),
    [2, 3, 4],
  );
  assert.deepEqual({ ...legacy }, { state: "scanning", token_digest: null, version: 0, kiosk_id: null });
  assert.deepEqual(
    ["business_id", "location_id", "kiosk_id", "token_digest", "expires_at", "version", "closed_reason"].filter(
      (name) => !columns(database, "checkout_sessions").includes(name),
    ),
    [],
  );
  assert.equal(columns(database, "idempotency_records").includes("request_fingerprint"), true);
  assert.deepEqual(
    ["staff_code", "reason_code", "session_version"].filter(
      (name) => !columns(database, "interventions").includes(name),
    ),
    [],
  );
  for (const table of ["kiosks", "audit_log", "staff_profiles", "staff_sessions"]) {
    assert.notEqual(columns(database, table).length, 0, table);
  }
  database.close();
});

test("a failed migration step rolls back every change and records no revision", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(checkoutSchema);
  database.exec("CREATE TABLE audit_log (conflicting TEXT)");

  assert.throws(() => migrate(database), /already exists/);
  assert.equal(columns(database, "checkout_sessions").includes("token_digest"), false);
  assert.equal(columns(database, "kiosks").length, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM schema_revision").get().n, 0);
  database.close();
});

test("migrate records the current revision on a freshly created database", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(checkoutSchema);
  migrate(database);

  assert.equal(
    database.prepare("SELECT MAX(revision) AS revision FROM schema_revision").get().revision,
    SCHEMA_REVISION,
  );
  database.close();
});

test("revision 4 only adds the expiry index: an upgrade from a revision 3 file keeps every row", () => {
  const path = createTempDatabase();
  const seeded = new DatabaseSync(path);
  seeded.exec(checkoutSchema);
  migrate(seeded);
  // A revision 3 file is a revision 4 file without the index and its schema_revision row.
  seeded.exec("DROP INDEX checkout_sessions_state_expires_idx");
  seeded.exec("DELETE FROM schema_revision WHERE revision = 4");
  const insert = seeded.prepare(
    "INSERT INTO checkout_sessions (id, state, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  );
  for (let index = 0; index < 5; index += 1) {
    insert.run(
      `session-${index}`,
      "scanning",
      "2026-11-01T00:00:00.000Z",
      "2026-11-01T00:00:00.000Z",
      "2026-11-01T00:03:00.000Z",
    );
  }
  seeded.prepare("INSERT INTO kiosks (id, business_id, location_id) VALUES ('kiosk-x', 'b', 'l')").run();
  const before = {
    sessions: seeded.prepare("SELECT COUNT(*) AS n FROM checkout_sessions").get().n,
    kiosks: seeded.prepare("SELECT COUNT(*) AS n FROM kiosks").get().n,
  };
  seeded.close();

  const upgraded = new DatabaseSync(path);
  migrate(upgraded);
  const after = {
    sessions: upgraded.prepare("SELECT COUNT(*) AS n FROM checkout_sessions").get().n,
    kiosks: upgraded.prepare("SELECT COUNT(*) AS n FROM kiosks").get().n,
  };
  const indexes = upgraded
    .prepare("PRAGMA index_list(checkout_sessions)")
    .all()
    .map((row) => row.name);
  const revisions = upgraded.prepare("SELECT revision FROM schema_revision ORDER BY revision").all();

  assert.deepEqual(after, before);
  assert.equal(indexes.includes("checkout_sessions_state_expires_idx"), true);
  assert.deepEqual(
    revisions.map((row) => row.revision),
    [2, 3, 4],
  );
  upgraded.close();
});

test("the expiry sweep query uses the state and expiry index", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(checkoutSchema);
  migrate(database);

  const plan = database
    .prepare(`EXPLAIN QUERY PLAN ${overdueSessionsSql}`)
    .all("2026-11-01T00:00:00.000Z")
    .map((row) => row.detail)
    .join("\n");

  assert.match(plan, /USING (COVERING )?INDEX checkout_sessions_state_expires_idx/);
  assert.doesNotMatch(plan, /SCAN checkout_sessions/);
  database.close();
});
