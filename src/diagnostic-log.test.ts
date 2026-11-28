import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBoundedDiagnosticLogger } from "./diagnostic-log.js";

test("bounded diagnostic logger rotates before the active log exceeds its cap", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chrome-mcp-broker-log-"));
  const file = join(root, "broker.log");
  t.after(async () => rm(root, { recursive: true, force: true }));

  await writeFile(file, "1234567890", "utf8");
  const log = createBoundedDiagnosticLogger(file, { maxBytes: 12, backups: 2 });
  log("abcd");
  log.flush();

  assert.equal(await readFile(`${file}.1`, "utf8"), "1234567890");
  assert.equal(await readFile(file, "utf8"), "abcd\n");
  assert.ok((await stat(file)).size <= 12);
});

test("bounded diagnostic logger retains only the configured backup count", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chrome-mcp-broker-log-"));
  const file = join(root, "broker.log");
  t.after(async () => rm(root, { recursive: true, force: true }));

  const log = createBoundedDiagnosticLogger(file, { maxBytes: 4, backups: 2 });
  log("1111");
  log.flush();
  log("2222");
  log.flush();
  log("3333");
  log.flush();
  log("4444");
  log.flush();

  assert.equal(await readFile(file, "utf8"), "4444\n");
  assert.equal(await readFile(`${file}.1`, "utf8"), "3333\n");
  assert.equal(await readFile(`${file}.2`, "utf8"), "2222\n");
  await assert.rejects(readFile(`${file}.3`, "utf8"), /ENOENT/);
});

test("small diagnostic entries are buffered and written as one batch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chrome-mcp-broker-log-"));
  const file = join(root, "broker.log");
  t.after(async () => rm(root, { recursive: true, force: true }));

  const log = createBoundedDiagnosticLogger(file, {
    maxBytes: 1024 * 1024,
    backups: 2,
    flushBytes: 64 * 1024,
    flushIntervalMs: 60_000,
  });
  for (let index = 0; index < 100; index += 1) {
    log(`entry-${index}`);
  }

  await assert.rejects(stat(file), /ENOENT/);
  log.flush();
  const contents = await readFile(file, "utf8");
  assert.match(contents, /^entry-0\n/);
  assert.match(contents, /entry-99\n$/);
  log.close();
});
