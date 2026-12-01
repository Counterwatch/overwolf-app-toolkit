// A log the app wrote itself (an ow-electron app, where Overwolf keeps no bundle):
// ISO timestamps, bare levels, one file or a folder of loose files, no Apps/ layout.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { readBundle } from "../engine/bundle.mjs";
import { diagnose } from "../engine/diagnose.mjs";
import { resolveBundleDir } from "../engine/extract.mjs";
import { parseLines } from "../engine/logline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FLAT = join(here, "fixtures", "flat-log");

test("parseLines reads ISO timestamps with a bare level, and LOG as INFO", () => {
  const [a, b, c] = parseLines(
    [
      "2026-01-01T11:00:01.000Z ERROR [background] [SyncService/run] Sync failed",
      "    at run (sync.js:1:1)",
      "2026-01-01T11:00:02.000Z LOG [background] plain console line",
      "2026-01-01T11:00:03+02:00 Starting without a level",
    ].join("\n"),
  );
  assert.equal(a.level, "ERROR");
  assert.equal(a.ts, Date.parse("2026-01-01T11:00:01.000Z"), "a Z timestamp is UTC");
  assert.ok(a.message.includes("at run (sync.js:1:1)"), "continuations still fold");
  assert.equal(b.level, "INFO");
  assert.equal(c.level, "UNKNOWN");
  assert.equal(c.message, "Starting without a level");
});

test("parseLines strips the NUL padding a truncated log file starts with", () => {
  const [e] = parseLines("\0\0\0\u00002026-01-01T11:00:00.000Z WARN padded");
  assert.equal(e.level, "WARN");
  assert.equal(e.message, "padded");
});

test("a folder of loose log files is a flat log of the named app", () => {
  const inv = readBundle(FLAT, { flatApp: "Example" });
  assert.equal(inv.valid, true);
  assert.equal(inv.layout, "flat");
  assert.deepEqual(inv.apps.map((a) => a.name), ["Example"]);
  const byName = Object.fromEntries(inv.files.map((f) => [f.name, f]));
  assert.equal(byName["app.log"].category, "app-log");
  assert.equal(byName["app.log"].rotation, 0);
  assert.equal(byName["app.1.log"].rotation, 1);
});

test("a single log file is accepted as input, plain or gzipped", () => {
  const plain = resolveBundleDir(join(FLAT, "app.log"));
  assert.equal(plain.extracted, false);
  assert.equal(readBundle(plain.dir).layout, "flat");

  const tmp = mkdtempSync(join(tmpdir(), "owlog-test-"));
  try {
    const gz = join(tmp, "upload.log.gz");
    writeFileSync(gz, gzipSync("2026-01-01T11:00:00.000Z ERROR boom\n"));
    const r = resolveBundleDir(gz);
    try {
      assert.equal(r.extracted, true);
      const d = diagnose(r.dir, { ownedApp: "Example" });
      assert.equal(d.bundle.layout, "flat");
      assert.equal(d.topErrors[0].sample, "boom");
    } finally {
      r.cleanup();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("diagnose reports a flat log's errors, warnings and app version under --app", () => {
  const d = diagnose(FLAT, { ownedApp: "Example" });
  assert.equal(d.bundle.valid, true);
  assert.equal(d.bundle.layout, "flat");
  assert.equal(d.ownedApp.name, "Example");
  assert.equal(d.ownedApp.matched, true);
  assert.equal(d.environment.appVersion, "1.2.0");
  assert.equal(d.topErrors.length, 1);
  assert.match(d.topErrors[0].sample, /Sync failed/);
  assert.equal(d.topErrors[0].file, "app.log", "a flat file is labelled by its own path, not Apps/<app>/");
  assert.equal(d.topWarnings.length, 1);
  assert.deepEqual(d.bundle.truncated, []);
});

test("an Overwolf bundle keeps its layout", () => {
  const d = diagnose(join(here, "fixtures", "sample-bundle"));
  assert.equal(d.bundle.layout, "overwolf");
});

test("a file over the read cap is read from its end, and the cut is reported", () => {
  const tmp = mkdtempSync(join(tmpdir(), "owlog-test-"));
  try {
    const old = Array.from({ length: 200 }, (_, i) => `2026-01-01T10:00:${String(i % 60).padStart(2, "0")}.000Z ERROR old error ${i}`);
    writeFileSync(join(tmp, "app.log"), [...old, "2026-01-02T10:00:00.000Z ERROR the newest error", ""].join("\n"));
    const d = diagnose(tmp, { ownedApp: "Example", maxReadBytes: 400 });
    assert.equal(d.bundle.truncated.length, 1);
    assert.equal(d.bundle.truncated[0].file, "app.log");
    assert.equal(d.bundle.truncated[0].readBytes, 400);
    assert.ok(d.topErrors.some((c) => /the newest error/.test(c.sample)), "the newest lines are read");
    assert.ok(!d.topErrors.some((c) => /old error 0\b/.test(c.sample)), "the oldest lines are not");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
