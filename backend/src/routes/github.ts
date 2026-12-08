import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ALLOWED_EXTENSIONS = new Set(['.js', '.ts', '.json', '.md']);
const DEFAULT_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
const DEFAULT_MAX_FILES = 500;

export interface FetchGithubTarballOptions {
  owner: string;
  repo: string;
  ref?: string;
  targetsDir: string;
  githubToken?: string;
  fetchFn?: typeof fetch;
  maxDownloadBytes?: number;
  maxFiles?: number;
}

export interface FetchGithubTarballResult {
  projectId: string;
  projectDir: string;
  fileCount: number;
}

export class TarballValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarballValidationError';
  }
}

interface TarEntry {
  name: string;
  typeflag: string;
  content: Buffer;
}

function readNullTerminatedString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zeroIdx = slice.indexOf(0);
  const end = zeroIdx === -1 ? slice.length : zeroIdx;
  return slice.subarray(0, end).toString('utf8');
}

export function parseTarBuffer(tarBuf: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // Two zero blocks mark end of archive
    if (header.every((b) => b === 0)) {
      break;
    }

    const rawName = readNullTerminatedString(header, 0, 100);
    const prefix = readNullTerminatedString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;

    const sizeOctal = readNullTerminatedString(header, 124, 12).trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    if (Number.isNaN(size) || size < 0) {
      throw new TarballValidationError(`Invalid tar entry size for '${fullName}'`);
    }

    const typeflag = String.fromCharCode(header[156] || 48); // '0' default
    const content = tarBuf.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    // Skip PAX extended headers ('x', 'g')
    if (typeflag === 'x' || typeflag === 'g') {
      continue;
    }

    entries.push({ name: fullName, typeflag, content });
  }

  return entries;
}

function validateAndStripTarPath(entryName: string): string | null {
  if (entryName.includes('\0') || entryName.includes('\\')) {
    throw new TarballValidationError(`Unsafe path in archive: '${entryName}'`);
  }

  const normalized = entryName.replace(/\/+$/, '');
  if (!normalized) return null;

  if (normalized.startsWith('/')) {
    throw new TarballValidationError(`Absolute path not allowed in archive: '${entryName}'`);
  }

  const parts = normalized.split('/');
  if (parts.some((p) => p === '..')) {
    throw new TarballValidationError(`Path traversal not allowed in archive: '${entryName}'`);
  }

  // GitHub tarballs wrap files in a top-level <owner>-<repo>-<sha>/ directory
  const stripped = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
  if (!stripped || stripped === '.') return null;

  return stripped;
}

async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (!Number.isNaN(declared) && declared > maxBytes) {
      throw new TarballValidationError(
        `Archive exceeds max download size (${maxBytes} bytes)`,
      );
    }
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new TarballValidationError(
        `Archive exceeds max download size (${maxBytes} bytes)`,
      );
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TarballValidationError(
          `Archive exceeds max download size (${maxBytes} bytes)`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  }

  return Buffer.concat(chunks);
}

export async function fetchAndExtractGithubRepo(
  options: FetchGithubTarballOptions,
): Promise<FetchGithubTarballResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const maxBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;

  const realTargetsRoot = fs.realpathSync(path.resolve(options.targetsDir));
  const refSegment = options.ref ? `/${encodeURIComponent(options.ref)}` : '';
  const url = `https://api.github.com/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/tarball${refSegment}`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'authz-review-agent',
  };
  if (options.githubToken) {
    headers.Authorization = `Bearer ${options.githubToken}`;
  }

  const response = await fetchFn(url, { headers });
  if (!response.ok) {
    throw new Error(`GitHub tarball download failed with HTTP ${response.status}`);
  }

  const gzBuf = await readResponseWithLimit(response, maxBytes);
  let tarBuf: Buffer;
  try {
    tarBuf = zlib.gunzipSync(gzBuf, { maxOutputLength: maxBytes * 10 });
  } catch {
    throw new TarballValidationError('Archive decompression failed or exceeded size limit');
  }
  const entries = parseTarBuffer(tarBuf);

  const projectId = `proj_${crypto.randomBytes(8).toString('hex')}`;
  const projectDir = path.join(realTargetsRoot, projectId);
  fs.mkdirSync(projectDir, { recursive: true });

  let fileCount = 0;

  try {
    for (const entry of entries) {
      // Skip directories ('5'), symlinks ('2'), and hardlinks ('1')
      if (entry.typeflag === '5' || entry.typeflag === '2' || entry.typeflag === '1') {
        // Still validate path so traversal entries aren't silently ignored
        validateAndStripTarPath(entry.name);
        continue;
      }

      if (entry.typeflag !== '0' && entry.typeflag !== '\0') {
        continue;
      }

      const relPath = validateAndStripTarPath(entry.name);
      if (!relPath) continue;

      const ext = path.extname(relPath).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        continue;
      }

      fileCount++;
      if (fileCount > maxFiles) {
        throw new TarballValidationError(
          `Archive exceeds max extracted file count (${maxFiles})`,
        );
      }

      const destPath = path.resolve(projectDir, relPath);
      if (!destPath.startsWith(projectDir + path.sep)) {
        throw new TarballValidationError(`Path escapes project directory: '${relPath}'`);
      }

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, entry.content);
    }
  } catch (err) {
    fs.rmSync(projectDir, { recursive: true, force: true });
    throw err;
  }

  return {
    projectId,
    projectDir,
    fileCount,
  };
}
