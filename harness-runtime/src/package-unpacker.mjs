import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_EXPANDED_BYTES = 200 * 1024 * 1024;

/**
 * Pure Node.js ZIP extractor (supports stored method 0 and deflate method 8)
 * with strict path-traversal rejection and expansion limits.
 */
export function parseZipEntries(buffer) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let cursor = centralDirOffset;
  let totalExpanded = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('Invalid ZIP archive: malformed Central Directory header');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    const normalized = sanitizeEntryPath(rawName);
    if (!normalized || rawName.endsWith('/')) {
      continue;
    }
    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error(`Invalid ZIP local header for ${normalized}`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${normalized}`);
    }
    if (uncompressedSize > 0 && data.length !== uncompressedSize) {
      throw new Error(`ZIP size mismatch for ${normalized}: expected ${uncompressedSize}, got ${data.length}`);
    }
    totalExpanded += data.length;
    if (totalExpanded > MAX_EXPANDED_BYTES) {
      throw new Error('ZIP archive exceeds maximum allowed expanded size');
    }
    entries.set(normalized, data);
  }
  return entries;
}

export function sanitizeEntryPath(entryName) {
  if (!entryName || entryName.includes('\0')) {
    throw new Error('Unsafe ZIP entry path');
  }
  const clean = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = clean.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) {
    throw new Error(`Path traversal rejected in ZIP entry: ${entryName}`);
  }
  return segments.join('/');
}

export async function downloadAndVerifyZip(url, expectedSha256) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`Failed to download package (${response.status} ${response.statusText})`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (expectedSha256) {
    const cleanExpected = expectedSha256.replace(/^sha256:/i, '').trim().toLowerCase();
    const actual = createHash('sha256').update(buffer).digest('hex');
    if (actual !== cleanExpected) {
      throw new Error(`Package SHA-256 mismatch: expected ${cleanExpected}, got ${actual}`);
    }
  }
  return buffer;
}

/**
 * Unpacks an AutoWonder task or capability ZIP into `targetDir`, projecting any bundled
 * skills into `<workspaceDir>/.dsh/skills/<skillName>/` so DeepSeek Harness discovers them natively.
 */
export async function unpackPackageZip(zipBuffer, targetDir, workspaceDir = targetDir) {
  const entries = parseZipEntries(zipBuffer);
  await mkdir(targetDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });

  for (const [relPath, data] of entries.entries()) {
    const dest = path.join(targetDir, relPath);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, data);

    // Mirror packaged skills (`skills/<name>/...`) into `<workspaceDir>/.dsh/skills/<name>/...`
    // so `dsh`'s built-in skill-filesystem plugin discovers and exposes them automatically.
    if (relPath.startsWith('skills/')) {
      const skillRel = relPath.slice('skills/'.length);
      if (skillRel) {
        const dshSkillDest = path.join(workspaceDir, '.dsh', 'skills', skillRel);
        await mkdir(path.dirname(dshSkillDest), { recursive: true });
        await writeFile(dshSkillDest, data);
      }
    }
  }

  return entries;
}

export async function readTextIfExists(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}
