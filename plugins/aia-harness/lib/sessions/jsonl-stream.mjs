// Streaming JSONL line reader. Splits on "\n" only: `node:readline` also breaks records at
// U+2028 and U+2029, which are legal raw inside a JSON string, so it corrupts transcripts.
import fs from "node:fs";

export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_HIGH_WATER_MARK = 1024 * 1024;

/**
 * Yields each non-empty line of a file, without the trailing "\r". A line longer than
 * `maxLineBytes` is dropped up to its next "\n" and `onOversize` is called once for it.
 * The next line is intact. Never loads the whole file.
 * shortcut: the cap counts UTF-16 units, not bytes, so a multi-byte line may slip past by
 * up to 3x; upgrade only if memory on a huge non-ASCII line ever matters.
 * @param {string} filePath
 * @param {{ maxLineBytes?: number, highWaterMark?: number, onOversize?: () => void }} [opts]
 * @returns {AsyncGenerator<string, void, void>}
 */
export async function* readLines(filePath, opts = {}) {
  const {
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    highWaterMark = DEFAULT_HIGH_WATER_MARK,
    onOversize,
  } = opts;
  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark });
  let buf = "";
  let skipping = false;
  for await (const chunk of stream) {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf("\n", start);
      if (nl === -1) break;
      const piece = chunk.slice(start, nl);
      start = nl + 1;
      if (skipping) {
        skipping = false;
        buf = "";
        continue;
      }
      let line = buf + piece;
      buf = "";
      if (line.length > maxLineBytes) {
        onOversize?.();
        continue;
      }
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line) yield line;
    }
    if (start < chunk.length && !skipping) {
      buf += chunk.slice(start);
      if (buf.length > maxLineBytes) {
        onOversize?.();
        buf = "";
        skipping = true;
      }
    }
  }
  if (!skipping && buf) {
    const line = buf.endsWith("\r") ? buf.slice(0, -1) : buf;
    if (line) yield line;
  }
}
