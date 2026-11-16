import { promises as fs } from "node:fs";
import path from "node:path";

export type LogLevel = "off" | "info" | "debug";

export function isLogLevel(value: unknown): value is LogLevel {
  return value === "off" || value === "info" || value === "debug";
}

export type EntryLevel = "info" | "warn" | "error" | "debug";

export interface LogEntry {
  seq: number;
  ts: number;
  level: EntryLevel;
  event: string;
  [key: string]: unknown;
}

export type LogData = Record<string, unknown>;

const MAX_ENTRIES = 1000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_STRING = 160;
const MAX_KEYS = 24;

export interface PluginLogOptions {
  file: string;
  level?: LogLevel;
  console?: boolean;
  maxEntries?: number;
  maxBytes?: number;
}

/**
 * Metadata-only diagnostic log for the plugin.
 *
 * It records event names, timings and sizes; callers must never pass file
 * contents, commands, prompts or tokens. Strings are still truncated and
 * objects are flattened defensively so an accidental argument cannot make the
 * log unbounded.
 */
export class PluginLog {
  readonly file: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private entries: LogEntry[] = [];
  private seq = 0;
  private bytes = 0;
  private pending: Promise<void> = Promise.resolve();
  private loaded = false;
  private _level: LogLevel;
  private _console: boolean;

  constructor(options: PluginLogOptions) {
    this.file = options.file;
    this._level = options.level ?? "info";
    this._console = options.console ?? false;
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? MAX_BYTES;
  }

  get level(): LogLevel {
    return this._level;
  }

  get consoleEnabled(): boolean {
    return this._console;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get count(): number {
    return this.entries.length;
  }

  setLevel(level: LogLevel): void {
    this._level = level;
  }

  setConsole(value: boolean): void {
    this._console = value;
  }

  /** Waits until queued file writes finish; used by tests and shutdown. */
  async flush(): Promise<void> {
    await this.pending;
  }

  /** Loads the tail of an existing file so logs survive a restart. */
  async loadTail(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    await this.pending;
    try {
      const text = await fs.readFile(this.file, "utf8");
      this.bytes = Buffer.byteLength(text);
      const lines = text.split("\n").filter((line) => line.trim().length > 0);
      for (const line of lines.slice(-this.maxEntries)) {
        try {
          const entry = JSON.parse(line) as LogEntry;
          if (
            typeof entry?.seq === "number" &&
            typeof entry.ts === "number" &&
            typeof entry.event === "string"
          ) {
            this.entries.push(entry);
            if (entry.seq > this.seq) this.seq = entry.seq;
          }
        } catch {
          // A truncated line at the end of the file must not break startup.
        }
      }
    } catch {
      // No log file yet.
    }
  }

  info(event: string, data: LogData = {}): void {
    this.log("info", event, data);
  }

  warn(event: string, data: LogData = {}): void {
    this.log("warn", event, data);
  }

  error(event: string, data: LogData = {}): void {
    this.log("error", event, data);
  }

  debug(event: string, data: LogData = {}): void {
    this.log("debug", event, data);
  }

  /** Newest entries first, optionally only those after `since`. */
  tail(limit = 200, since = 0): LogEntry[] {
    const safe = Math.max(1, Math.min(this.maxEntries, Math.trunc(limit) || 200));
    return this.entries.filter((entry) => entry.seq > since).slice(-safe).reverse();
  }

  async clear(): Promise<void> {
    this.entries = [];
    this.bytes = 0;
    try {
      await this.pending;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(this.file, "", { encoding: "utf8", mode: 0o600 });
    } catch {
      // Clearing the file is best effort; the in-memory ring is already empty.
    }
  }

  private allows(level: EntryLevel): boolean {
    if (this._level === "off") return false;
    return level !== "debug" || this._level === "debug";
  }

  private log(level: EntryLevel, event: string, data: LogData): void {
    if (!this.allows(level)) return;
    const clean = sanitize(data);
    const entry: LogEntry = {
      seq: ++this.seq,
      ts: Date.now(),
      level,
      event,
      ...clean,
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    if (this._console) {
      const line = `[lm-computer] ${level} ${event} ${JSON.stringify(clean)}`;
      if (level === "error") console.error(line);
      else console.log(line);
    }
    const line = `${JSON.stringify(entry)}\n`;
    this.pending = this.pending.then(() => this.append(line)).catch(() => {
      // Logging must never break a tool call.
    });
  }

  private async append(line: string): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.appendFile(this.file, line, { encoding: "utf8", mode: 0o600 });
      this.bytes += Buffer.byteLength(line);
      if (this.bytes >= this.maxBytes) await this.rotate();
    } catch {
      // Disk full or read-only home: the ring still works for /api/logs.
    }
  }

  private async rotate(): Promise<void> {
    try {
      await fs.rename(this.file, `${this.file}.1`);
    } catch {
      // Another process may hold the file; keep appending instead of losing it.
    }
    this.bytes = 0;
  }
}

function sanitize(data: LogData): LogData {
  const out: LogData = {};
  for (const [key, value] of Object.entries(data).slice(0, MAX_KEYS)) {
    if (value === undefined) continue;
    out[key] = clean(value);
  }
  return out;
}

function clean(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (depth >= 3) return "[depth]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => clean(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(
      0,
      MAX_KEYS,
    )) {
      out[key] = clean(item, depth + 1);
    }
    return out;
  }
  return String(value);
}
