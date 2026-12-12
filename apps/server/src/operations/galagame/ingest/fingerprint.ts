import { createHash } from "node:crypto";

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Line counting: a file that ends with a newline has as many lines as newlines;
 * a trailing unterminated line still counts. Both branches are asserted in tests
 * because every citation in the module depends on this being exact.
 */
export function countLines(text: string): number {
  if (!text.length) return 0;
  let count = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  if (text.charCodeAt(text.length - 1) === 10) count -= 1;
  return count;
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}
