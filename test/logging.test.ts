import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PluginLog } from "../src/core/logging";

let home: string;
let file: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "lmc-log-"));
  file = path.join(home, "logs", "lm-computer.jsonl");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("PluginLog", () => {
  it("records info events and hides debug until the level is raised", async () => {
    const log = new PluginLog({ file, level: "info" });
    log.info("tool.call", { tool: "fs_write", ms: 12, ok: true });
    log.debug("tool.start", { tool: "fs_write" });
    await log.flush();

    const entries = log.tail();
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe("tool.call");
    expect(entries[0].tool).toBe("fs_write");
    expect(entries[0].ms).toBe(12);

    log.setLevel("debug");
    log.debug("tool.start", { tool: "fs_write" });
    await log.flush();
    expect(log.tail()).toHaveLength(2);

    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]).event).toBe("tool.start");
  });

  it("drops everything when logging is off", async () => {
    const log = new PluginLog({ file, level: "off" });
    log.info("tool.call", { tool: "fs_write" });
    log.error("tool.fail", { tool: "fs_write" });
    await log.flush();

    expect(log.tail()).toEqual([]);
    expect(log.count).toBe(0);
  });

  it("truncates long strings and arrays defensively", async () => {
    const log = new PluginLog({ file });
    log.info("http.request", {
      long: "x".repeat(1000),
      list: Array.from({ length: 100 }, (_, index) => index),
      nested: { a: "y".repeat(1000) },
    });
    await log.flush();

    const entry = log.tail()[0];
    expect((entry.long as string).length).toBeLessThanOrEqual(161);
    expect((entry.list as number[]).length).toBe(20);
    expect(((entry.nested as { a: string }).a as string).length).toBeLessThanOrEqual(
      161,
    );
  });

  it("filters by sequence and returns newest first", async () => {
    const log = new PluginLog({ file });
    log.info("one");
    log.info("two");
    log.info("three");
    await log.flush();

    expect(log.tail(2).map((entry) => entry.event)).toEqual(["three", "two"]);
    const first = log.tail(1)[0].seq;
    expect(log.tail(10, first)).toEqual([]);
    expect(log.tail(10, first - 1).map((entry) => entry.event)).toEqual(["three"]);
  });

  it("loads the tail of an existing file after a restart", async () => {
    const first = new PluginLog({ file });
    first.info("tool.call", { tool: "fs_read", ms: 3 });
    first.info("tool.call", { tool: "fs_write", ms: 7 });
    await first.flush();

    const second = new PluginLog({ file });
    await second.loadTail();
    expect(second.count).toBe(2);
    expect(second.lastSeq).toBe(2);
    expect(second.tail(1)[0].tool).toBe("fs_write");

    second.info("tool.call", { tool: "fs_list" });
    expect(second.tail(1)[0].seq).toBe(3);
  });

  it("rotates the file at the byte limit", async () => {
    const log = new PluginLog({
      file,
      maxBytes: 200,
      maxEntries: 100,
    });
    for (let index = 0; index < 20; index++) {
      log.info("tool.call", { tool: "fs_write", index });
    }
    log.info("tool.call", { tool: "fs_write", final: true });
    await log.flush();

    const rotated = await stat(`${file}.1`).catch(() => null);
    expect(rotated?.isFile()).toBe(true);
    const current = await stat(file).catch(() => null);
    if (current) expect(current.size).toBeLessThanOrEqual(200);
  });

  it("clears the ring and the file", async () => {
    const log = new PluginLog({ file });
    log.info("tool.call", { tool: "fs_write" });
    await log.flush();
    expect(log.count).toBe(1);

    await log.clear();
    expect(log.count).toBe(0);
    expect(await readFile(file, "utf8")).toBe("");
  });
});
