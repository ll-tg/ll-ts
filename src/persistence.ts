import { open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { deserialize, serialize } from "node:v8";

const MAGIC = Buffer.from("LLPB");
const VERSION = 1;
const HEADER = 9;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** Encode a native Node value as a versioned, bounded length-prefixed binary frame. */
export function encodeFrame(value: unknown): Buffer {
  const payload = serialize(value);
  if (payload.byteLength > MAX_FRAME_BYTES)
    throw new Error("persistence frame exceeds limit");
  const frame = Buffer.allocUnsafe(HEADER + payload.byteLength);
  MAGIC.copy(frame, 0);
  frame.writeUInt8(VERSION, 4);
  frame.writeUInt32BE(payload.byteLength, 5);
  payload.copy(frame, HEADER);
  return frame;
}

/** Decode concatenated frames; optionally discard only an incomplete final frame. */
export function decodeFrames<T>(data: Buffer, recoverTail = false): T[] {
  return decodeFramesWithLength<T>(data, recoverTail).values;
}

/** Decode frames and report the byte offset after the last complete frame. */
export function decodeFramesWithLength<T>(
  data: Buffer,
  recoverTail = false,
): { values: T[]; validBytes: number } {
  const values: T[] = [];
  let offset = 0;
  while (offset < data.length) {
    if (data.length - offset < HEADER) {
      if (recoverTail) break;
      throw new Error("truncated persistence frame header");
    }
    if (!data.subarray(offset, offset + 4).equals(MAGIC))
      throw new Error("invalid persistence frame magic");
    const version = data.readUInt8(offset + 4);
    if (version !== VERSION)
      throw new Error(`unsupported persistence format version ${version}`);
    const length = data.readUInt32BE(offset + 5);
    if (length > MAX_FRAME_BYTES)
      throw new Error("persistence frame exceeds recovery limit");
    if (data.length - offset - HEADER < length) {
      if (recoverTail) break;
      throw new Error("truncated persistence frame payload");
    }
    try {
      values.push(
        deserialize(
          data.subarray(offset + HEADER, offset + HEADER + length),
        ) as T,
      );
    } catch {
      throw new Error("corrupt persistence frame payload");
    }
    offset += HEADER + length;
  }
  return { values, validBytes: offset };
}

/** Append to a private persistence file and flush both file contents and directory entry. */
export async function appendDurably(
  path: string,
  contents: Buffer | string,
): Promise<void> {
  const file = await open(path, "a", 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
}

/** Replace a file atomically after flushing its contents and rename metadata. */
export async function replaceDurably(
  path: string,
  contents: Buffer | string,
): Promise<void> {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Remove an incomplete trailing frame and persist the recovered file length. */
export async function truncateDurably(
  path: string,
  length: number,
): Promise<void> {
  const file = await open(path, "r+");
  try {
    await file.truncate(length);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !["EINVAL", "ENOTSUP", "EBADF", "EISDIR"].includes(code))
      throw error;
  } finally {
    await directory.close();
  }
}
