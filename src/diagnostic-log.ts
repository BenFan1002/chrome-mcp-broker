import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";

export interface BoundedDiagnosticLoggerOptions {
  maxBytes: number;
  backups: number;
  flushBytes?: number;
  flushIntervalMs?: number;
}

export interface BoundedDiagnosticLogger {
  (line: string): void;
  flush(): void;
  close(): void;
}

export function createBoundedDiagnosticLogger(
  file: string,
  options: BoundedDiagnosticLoggerOptions,
): BoundedDiagnosticLogger {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw new Error("maxBytes must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(options.backups) || options.backups < 0) {
    throw new Error("backups must be a non-negative safe integer.");
  }
  const flushBytes = options.flushBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(flushBytes) || flushBytes <= 0) {
    throw new Error("flushBytes must be a positive safe integer.");
  }
  const flushIntervalMs = options.flushIntervalMs ?? 5_000;
  if (!Number.isSafeInteger(flushIntervalMs) || flushIntervalMs <= 0) {
    throw new Error("flushIntervalMs must be a positive safe integer.");
  }

  mkdirSync(dirname(file), { recursive: true });
  let currentBytes = existsSync(file) ? statSync(file).size : 0;
  let buffered = "";
  let bufferedBytes = 0;

  const flush = () => {
    if (bufferedBytes === 0) return;
    const payload = buffered;
    const payloadBytes = bufferedBytes;
    if (currentBytes > 0 && currentBytes + payloadBytes > options.maxBytes) {
      rotate(file, options.backups);
      currentBytes = 0;
    }

    try {
      appendFileSync(file, payload, "utf8");
      currentBytes += payloadBytes;
      buffered = "";
      bufferedBytes = 0;
    } catch {
      // The timer calls flush too, so a failing disk must never throw and
      // crash the broker. Keep the payload for the next retry, but do not
      // let a dead disk grow the in-memory buffer without bound.
      if (bufferedBytes > options.maxBytes) {
        buffered = "";
        bufferedBytes = 0;
      }
    }
  };

  const timer = setInterval(flush, flushIntervalMs);
  timer.unref();

  const log = ((line: string) => {
    const payload = `${line}\n`;
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    buffered += payload;
    bufferedBytes += payloadBytes;
    if (bufferedBytes >= flushBytes) {
      flush();
    }
  }) as BoundedDiagnosticLogger;
  log.flush = flush;
  log.close = () => {
    clearInterval(timer);
    flush();
  };
  return log;
}

function rotate(file: string, backups: number): void {
  if (backups === 0) {
    if (existsSync(file)) unlinkSync(file);
    return;
  }

  const oldest = `${file}.${backups}`;
  if (existsSync(oldest)) unlinkSync(oldest);
  for (let index = backups - 1; index >= 1; index -= 1) {
    const source = `${file}.${index}`;
    if (existsSync(source)) renameSync(source, `${file}.${index + 1}`);
  }
  if (existsSync(file)) renameSync(file, `${file}.1`);
}
