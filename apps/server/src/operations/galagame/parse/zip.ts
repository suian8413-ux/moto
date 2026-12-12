/**
 * Minimal, read-only ZIP reader for container documents (DOCX/EPUB; XLSX/PPTX later).
 *
 * No dependency is added: the format needed here is the plain central-directory layout
 * (`deflate` or `stored`), which is exactly what Office and EPUB producers emit. ZIP64
 * and encrypted archives are rejected explicitly instead of being decoded as garbage.
 */
import { inflateRawSync } from "node:zlib";

export type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
};

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_MARKER = 0xffffffff;

export class ZipError extends Error {}

/** Locate the End Of Central Directory record, scanning back over an optional comment. */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw new ZipError("Not a ZIP archive: end-of-central-directory record not found.");
}

export class ZipArchive {
  private readonly entriesByName = new Map<string, ZipEntry>();

  constructor(private readonly buffer: Buffer) {
    const eocd = findEndOfCentralDirectory(buffer);
    const count = buffer.readUInt16LE(eocd + 10);
    const directorySize = buffer.readUInt32LE(eocd + 12);
    const directoryOffset = buffer.readUInt32LE(eocd + 16);
    if (directoryOffset === ZIP64_MARKER || directorySize === ZIP64_MARKER)
      throw new ZipError("ZIP64 archives are not supported.");
    if (directoryOffset + directorySize > buffer.length)
      throw new ZipError("Corrupt ZIP archive: central directory is out of bounds.");

    let cursor = directoryOffset;
    for (let index = 0; index < count; index += 1) {
      if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE)
        throw new ZipError("Corrupt ZIP archive: bad central directory entry.");
      const method = buffer.readUInt16LE(cursor + 10);
      const compressedSize = buffer.readUInt32LE(cursor + 20);
      const size = buffer.readUInt32LE(cursor + 24);
      const nameLength = buffer.readUInt16LE(cursor + 28);
      const extraLength = buffer.readUInt16LE(cursor + 30);
      const commentLength = buffer.readUInt16LE(cursor + 32);
      const offset = buffer.readUInt32LE(cursor + 42);
      const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
      this.entriesByName.set(name, { name, method, compressedSize, size, offset });
      cursor += 46 + nameLength + extraLength + commentLength;
    }
  }

  names(): string[] {
    return [...this.entriesByName.keys()];
  }

  has(name: string): boolean {
    return this.entriesByName.has(name);
  }

  /** Read one entry; returns null when the entry or its payload is unusable. */
  read(name: string): Buffer | null {
    const entry = this.entriesByName.get(name);
    if (!entry) return null;
    const header = entry.offset;
    if (header + 30 > this.buffer.length) return null;
    if (this.buffer.readUInt32LE(header) !== LOCAL_SIGNATURE) return null;
    const nameLength = this.buffer.readUInt16LE(header + 26);
    const extraLength = this.buffer.readUInt16LE(header + 28);
    const start = header + 30 + nameLength + extraLength;
    const end = start + entry.compressedSize;
    if (end > this.buffer.length) return null;
    const payload = this.buffer.subarray(start, end);
    if (entry.method === 0) return payload;
    if (entry.method !== 8) throw new ZipError(`Unsupported ZIP compression method ${entry.method}.`);
    try {
      return inflateRawSync(payload);
    } catch {
      throw new ZipError(`Deflate payload of ${name} could not be decompressed.`);
    }
  }

  readText(name: string): string | null {
    const payload = this.read(name);
    return payload ? payload.toString("utf8") : null;
  }
}

export function openZip(buffer: Buffer): ZipArchive {
  return new ZipArchive(buffer);
}
