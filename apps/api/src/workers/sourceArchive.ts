import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';

export type ArchiveValidationFailureCode =
  | 'BUILD_SOURCE_ARCHIVE_INVALID'
  | 'BUILD_OUTPUT_INVALID'
  | 'BUILD_OUTPUT_LIMIT_EXCEEDED';

export class ArchiveSecurityError extends Error {
  public readonly code: ArchiveValidationFailureCode;

  constructor(code: ArchiveValidationFailureCode, message: string) {
    super(message);
    this.name = 'ArchiveSecurityError';
    this.code = code;
  }
}

export interface SanitizedArchiveEntry {
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly mode: number;
  readonly content: Buffer;
}

export interface SanitizeSourceArchiveOptions {
  readonly maxArchiveBytes: number;
  readonly maxExtractedBytes: number;
  readonly maxFiles: number;
  readonly uid: number;
  readonly gid: number;
}

export interface SanitizedSourceTarResult {
  readonly tarBuffer: Buffer;
  readonly fileCount: number;
  readonly totalExtractedBytes: number;
}

export interface InspectOutputArchiveOptions {
  readonly outputDirectory: string;
  readonly maxOutputBytes: number;
  readonly maxOutputFiles: number;
}

export interface InspectedBuildOutputSummary {
  readonly directory: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly digestSha256: string;
}

export interface PackedBuildArtifactResult {
  readonly summary: InspectedBuildOutputSummary;
  readonly tarGzBuffer: Buffer;
  readonly artifactBytes: number;
  readonly sha256Digest: string;
}

const TAR_BLOCK_SIZE = 512;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function parseOctalField(
  block: Buffer,
  offset: number,
  length: number,
  errorCode: ArchiveValidationFailureCode = 'BUILD_SOURCE_ARCHIVE_INVALID',
): number {
  const slice = block.subarray(offset, offset + length);
  const str = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (str.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/.test(str)) {
    throw new ArchiveSecurityError(errorCode, `Invalid octal tar header field '${str}'`);
  }
  return Number.parseInt(str, 8);
}

function parseTarSize(
  block: Buffer,
  offset: number,
  length: number,
  errorCode: ArchiveValidationFailureCode = 'BUILD_SOURCE_ARCHIVE_INVALID',
): number {
  const firstByte = block[offset] ?? 0;
  // Base-256 GNU/POSIX size encoding (high bit set)
  if ((firstByte & 0x80) !== 0) {
    let size = firstByte & 0x7f;
    for (let i = 1; i < length; i += 1) {
      size = size * 256 + (block[offset + i] ?? 0);
      if (!Number.isSafeInteger(size)) {
        throw new ArchiveSecurityError(errorCode, 'Tar entry size exceeds safe integer range');
      }
    }
    return size;
  }
  return parseOctalField(block, offset, length, errorCode);
}

function readNullTerminatedAscii(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const zeroIdx = slice.indexOf(0);
  const trimmed = zeroIdx === -1 ? slice : slice.subarray(0, zeroIdx);
  return trimmed.toString('utf8');
}

function verifyTarHeaderChecksum(
  block: Buffer,
  errorCode: ArchiveValidationFailureCode = 'BUILD_SOURCE_ARCHIVE_INVALID',
): boolean {
  const expected = parseOctalField(block, 148, 8, errorCode);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 32 : (block[i] ?? 0);
  }
  return sum === expected;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

function parsePaxRecords(
  buf: Buffer,
  errorCode: ArchiveValidationFailureCode = 'BUILD_SOURCE_ARCHIVE_INVALID',
): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  const text = buf.toString('utf8');
  while (offset < text.length) {
    const spaceIdx = text.indexOf(' ', offset);
    if (spaceIdx <= offset) {
      throw new ArchiveSecurityError(errorCode, 'Malformed PAX header record');
    }
    const lenStr = text.slice(offset, spaceIdx);
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isInteger(recordLen) || recordLen <= 0 || offset + recordLen > text.length) {
      throw new ArchiveSecurityError(errorCode, 'Invalid PAX record length');
    }
    const line = text.slice(spaceIdx + 1, offset + recordLen);
    if (!line.endsWith('\n')) {
      throw new ArchiveSecurityError(errorCode, 'Unterminated PAX record');
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
      const key = line.slice(0, eqIdx);
      const val = line.slice(eqIdx + 1, -1);
      records[key] = val;
    }
    offset += recordLen;
  }
  return records;
}

function validateAndNormalizeRelativeArchivePath(
  rawPath: string,
  options: {
    readonly stripRootSegment: boolean;
    readonly seenRootName: { value: string | null };
    readonly errorCode: ArchiveValidationFailureCode;
  },
): string | null {
  if (rawPath.length === 0 || CONTROL_CHAR_PATTERN.test(rawPath)) {
    throw new ArchiveSecurityError(
      options.errorCode,
      'Archive entry contains empty or control characters in path',
    );
  }
  if (rawPath.includes('\\') || /^[A-Za-z]:/.test(rawPath)) {
    throw new ArchiveSecurityError(
      options.errorCode,
      'Archive entry contains invalid Windows path separator or drive prefix',
    );
  }
  if (rawPath.startsWith('/')) {
    throw new ArchiveSecurityError(
      options.errorCode,
      'Archive entry contains disallowed absolute path',
    );
  }

  const trimmed = rawPath.replace(/\/+$/, '');
  if (trimmed.length === 0 || trimmed === '.') {
    return null;
  }

  const rawSegments = trimmed.split('/');
  for (const seg of rawSegments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new ArchiveSecurityError(
        options.errorCode,
        'Archive entry contains path traversal or invalid segment',
      );
    }
  }

  let effectiveSegments = rawSegments;
  if (options.stripRootSegment) {
    const topDir = rawSegments[0]!;
    if (options.seenRootName.value === null) {
      options.seenRootName.value = topDir;
    } else if (options.seenRootName.value !== topDir) {
      throw new ArchiveSecurityError(
        options.errorCode,
        'Source archive must contain a single deterministic root directory',
      );
    }
    effectiveSegments = rawSegments.slice(1);
    if (effectiveSegments.length === 0) {
      return null;
    }
  }

  if (effectiveSegments[0] === '.git') {
    return null;
  }

  const normalized = effectiveSegments.join('/');
  if (Buffer.byteLength(normalized, 'utf8') > 250) {
    throw new ArchiveSecurityError(
      options.errorCode,
      'Archive entry path exceeds safe maximum length',
    );
  }

  return normalized;
}

interface ParsedTarEntry {
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly mode: number;
  readonly content: Buffer;
}

function parseValidatedTarBuffer(
  tarBuffer: Buffer,
  options: {
    readonly stripRootSegment: boolean;
    readonly maxFiles: number;
    readonly maxBytes: number;
    readonly errorCode: ArchiveValidationFailureCode;
    readonly limitExceededCode?: ArchiveValidationFailureCode;
  },
): { entries: ParsedTarEntry[]; totalBytes: number } {
  if (tarBuffer.length % TAR_BLOCK_SIZE !== 0) {
    throw new ArchiveSecurityError(
      options.errorCode,
      'Archive stream is truncated or not aligned to 512-byte tar blocks',
    );
  }

  let offset = 0;
  let totalBytes = 0;
  let fileCount = 0;
  let nextPaxPath: string | null = null;
  let nextPaxSize: number | null = null;
  let nextGnuLongPath: string | null = null;
  const seenRootName: { value: string | null } = { value: null };
  const seenPaths = new Set<string>();
  const entries: ParsedTarEntry[] = [];

  while (offset + TAR_BLOCK_SIZE <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE);
    offset += TAR_BLOCK_SIZE;

    if (isZeroBlock(header)) {
      continue;
    }

    if (!verifyTarHeaderChecksum(header, options.errorCode)) {
      throw new ArchiveSecurityError(options.errorCode, 'Invalid tar entry header checksum');
    }

    const typeByte = header[156] ?? 0;
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const rawName = readNullTerminatedAscii(header, 0, 100);
    const rawPrefix = readNullTerminatedAscii(header, 345, 155);
    const mode = parseOctalField(header, 100, 8, options.errorCode);
    let size = parseTarSize(header, 124, 12, options.errorCode);

    if (nextPaxSize !== null) {
      size = nextPaxSize;
    }

    if (size < 0 || !Number.isSafeInteger(size)) {
      throw new ArchiveSecurityError(options.errorCode, 'Invalid negative or oversized tar entry');
    }

    const paddedDataSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    if (offset + paddedDataSize > tarBuffer.length) {
      throw new ArchiveSecurityError(options.errorCode, 'Archive entry extends past end of stream');
    }

    const content = tarBuffer.subarray(offset, offset + size);
    offset += paddedDataSize;

    // PAX global header ('g') e.g., GitHub commit comment — consume safely and continue
    if (typeFlag === 'g') {
      nextPaxPath = null;
      nextPaxSize = null;
      continue;
    }

    // PAX extended header ('x') for next entry path / size
    if (typeFlag === 'x') {
      if (size > 65_536) {
        throw new ArchiveSecurityError(options.errorCode, 'PAX metadata header exceeds size limit');
      }
      const pax = parsePaxRecords(content, options.errorCode);
      if (typeof pax.path === 'string') {
        nextPaxPath = pax.path;
      }
      if (typeof pax.size === 'string') {
        const parsedPaxSize = Number.parseInt(pax.size, 10);
        if (!Number.isSafeInteger(parsedPaxSize) || parsedPaxSize < 0) {
          throw new ArchiveSecurityError(options.errorCode, 'Invalid PAX size attribute');
        }
        nextPaxSize = parsedPaxSize;
      }
      continue;
    }

    // GNU LongLink / LongName ('L')
    if (typeFlag === 'L') {
      if (size > 65_536) {
        throw new ArchiveSecurityError(options.errorCode, 'GNU long path metadata exceeds limit');
      }
      nextGnuLongPath = content.toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    // Strictly reject symlinks ('2'), hardlinks ('1'), devices ('3','4'), FIFOs ('6'), sockets, and unknown types
    if (typeFlag !== '0' && typeFlag !== '5') {
      throw new ArchiveSecurityError(
        options.errorCode,
        `Unsupported or unsafe archive entry type '${typeFlag}'`,
      );
    }

    const combinedName =
      nextPaxPath ??
      nextGnuLongPath ??
      (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName);
    nextPaxPath = null;
    nextPaxSize = null;
    nextGnuLongPath = null;

    const normalizedPath = validateAndNormalizeRelativeArchivePath(combinedName, {
      stripRootSegment: options.stripRootSegment,
      seenRootName,
      errorCode: options.errorCode,
    });

    if (normalizedPath === null) {
      continue;
    }

    if (seenPaths.has(normalizedPath)) {
      throw new ArchiveSecurityError(
        options.errorCode,
        `Duplicate archive entry path '${normalizedPath}'`,
      );
    }
    seenPaths.add(normalizedPath);

    const limitCode = options.limitExceededCode ?? options.errorCode;
    if (typeFlag === '0') {
      fileCount += 1;
      if (fileCount > options.maxFiles) {
        throw new ArchiveSecurityError(
          limitCode,
          `Archive file count exceeds maximum limit (${options.maxFiles})`,
        );
      }
      totalBytes += size;
      if (totalBytes > options.maxBytes) {
        throw new ArchiveSecurityError(
          limitCode,
          `Archive extracted size exceeds maximum limit (${options.maxBytes} bytes)`,
        );
      }
    }

    const safeMode =
      typeFlag === '5' ? 0o755 : (mode & 0o111) !== 0 ? 0o755 : 0o644;

    entries.push({
      path: normalizedPath,
      type: typeFlag === '5' ? 'directory' : 'file',
      mode: safeMode,
      content: typeFlag === '0' ? Buffer.from(content) : Buffer.alloc(0),
    });
  }

  // Reject file-over-directory / parent-is-file collisions
  const fileSet = new Set(entries.filter((e) => e.type === 'file').map((e) => e.path));
  for (const entry of entries) {
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (fileSet.has(parent)) {
        throw new ArchiveSecurityError(
          options.errorCode,
          `Archive entry '${entry.path}' conflicts with file at parent path '${parent}'`,
        );
      }
    }
  }

  return { entries, totalBytes };
}

function writeOctalField(buf: Buffer, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, '0');
  if (octal.length > length - 1) {
    throw new Error(`Value ${value} overflows tar octal field of length ${length}`);
  }
  buf.write(octal, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function splitUstarPath(entryPath: string): { name: string; prefix: string } | null {
  const bytesLen = Buffer.byteLength(entryPath, 'utf8');
  if (bytesLen <= 99) {
    return { name: entryPath, prefix: '' };
  }
  const searchEnd = entryPath.endsWith('/') ? entryPath.length - 2 : entryPath.length - 1;
  const slashIdx = entryPath.lastIndexOf('/', searchEnd);
  if (slashIdx > 0) {
    const prefix = entryPath.slice(0, slashIdx);
    const name = entryPath.slice(slashIdx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 154 && Buffer.byteLength(name, 'utf8') <= 99) {
      return { name, prefix };
    }
  }
  return null;
}

function buildPaxPathHeaderBlock(fullPath: string): Buffer[] {
  const payloadBase = ` path=${fullPath}\n`;
  let totalLen = Buffer.byteLength(payloadBase, 'utf8') + String(Buffer.byteLength(payloadBase, 'utf8')).length;
  // Converge exact PAX length prefix length (e.g., 9 -> 10 boundary)
  for (let i = 0; i < 3; i += 1) {
    const candidate = `${totalLen}${payloadBase}`;
    const actualLen = Buffer.byteLength(candidate, 'utf8');
    if (actualLen === totalLen) {
      break;
    }
    totalLen = actualLen;
  }
  const paxContent = Buffer.from(`${totalLen}${payloadBase}`, 'utf8');
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  header.write('PaxHeaders.0/entry', 0, 100, 'utf8');
  writeOctalField(header, 100, 8, 0o644);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, paxContent.length);
  writeOctalField(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = 0x78; // 'x' PAX extended header
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    checksum += header[i] ?? 0;
  }
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;

  const rem = paxContent.length % TAR_BLOCK_SIZE;
  const padded = rem === 0 ? paxContent : Buffer.concat([paxContent, Buffer.alloc(TAR_BLOCK_SIZE - rem, 0)]);
  return [header, padded];
}

export function buildCanonicalUstarTar(
  entries: ReadonlyArray<SanitizedArchiveEntry>,
  owner: { readonly uid: number; readonly gid: number },
): Buffer {
  const chunks: Buffer[] = [];

  for (const entry of entries) {
    const formattedPath =
      entry.type === 'directory' && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path;
    const split = splitUstarPath(formattedPath);
    let name: string;
    let prefix = '';

    if (split) {
      name = split.name;
      prefix = split.prefix;
    } else {
      chunks.push(...buildPaxPathHeaderBlock(formattedPath));
      name = `pax-entry-${chunks.length}`;
    }

    const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
    header.write(name, 0, 100, 'utf8');
    writeOctalField(header, 100, 8, entry.mode & 0o777);
    writeOctalField(header, 108, 8, owner.uid);
    writeOctalField(header, 116, 8, owner.gid);
    writeOctalField(header, 124, 12, entry.type === 'file' ? entry.content.length : 0);
    writeOctalField(header, 136, 12, 0);
    header.fill(0x20, 148, 156); // Checksum placeholder spaces
    header[156] = entry.type === 'directory' ? 0x35 : 0x30; // '5' or '0'
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    if (prefix.length > 0) {
      header.write(prefix, 345, 155, 'utf8');
    }

    let checksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
      checksum += header[i] ?? 0;
    }
    const checksumOctal = checksum.toString(8).padStart(6, '0');
    header.write(checksumOctal, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);

    if (entry.type === 'file' && entry.content.length > 0) {
      chunks.push(entry.content);
      const remainder = entry.content.length % TAR_BLOCK_SIZE;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0));
      }
    }
  }

  // Standard tar two-block zero trailer
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));
  return Buffer.concat(chunks);
}

export async function decompressGzipBounded(
  compressedBuffer: Buffer,
  maxOutputBytes: number,
  errorCode: ArchiveValidationFailureCode = 'BUILD_SOURCE_ARCHIVE_INVALID',
): Promise<Buffer> {
  if (compressedBuffer.length === 0) {
    throw new ArchiveSecurityError(errorCode, 'Source archive payload is empty');
  }

  return new Promise<Buffer>((resolve, reject) => {
    const gunzip = zlib.createGunzip();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      gunzip.destroy();
      reject(
        err instanceof ArchiveSecurityError
          ? err
          : new ArchiveSecurityError(errorCode, 'Source archive is not a valid gzip stream'),
      );
    };

    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length;
        if (totalBytes > maxOutputBytes) {
          callback(
            new ArchiveSecurityError(
              errorCode,
              `Decompressed archive exceeds maximum limit (${maxOutputBytes} bytes)`,
            ),
          );
          return;
        }
        chunks.push(chunk);
        callback();
      },
    });

    gunzip.on('error', fail);
    limiter.on('error', fail);
    limiter.on('finish', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });

    gunzip.pipe(limiter);
    gunzip.end(compressedBuffer);
  });
}

/**
 * Validates an untrusted GitHub `.tar.gz` source archive in memory without touching
 * the worker host filesystem and repacks it into a sanitized canonical USTAR archive.
 */
export async function sanitizeGitHubSourceTarball(
  compressedTarGz: Buffer,
  options: SanitizeSourceArchiveOptions,
): Promise<SanitizedSourceTarResult> {
  if (compressedTarGz.length > options.maxArchiveBytes) {
    throw new ArchiveSecurityError(
      'BUILD_SOURCE_ARCHIVE_INVALID',
      `Source archive download exceeds maximum size (${options.maxArchiveBytes} bytes)`,
    );
  }

  const decompressed = await decompressGzipBounded(
    compressedTarGz,
    options.maxExtractedBytes,
    'BUILD_SOURCE_ARCHIVE_INVALID',
  );

  const parsed = parseValidatedTarBuffer(decompressed, {
    stripRootSegment: true,
    maxFiles: options.maxFiles,
    maxBytes: options.maxExtractedBytes,
    errorCode: 'BUILD_SOURCE_ARCHIVE_INVALID',
  });

  if (parsed.entries.length === 0) {
    throw new ArchiveSecurityError(
      'BUILD_SOURCE_ARCHIVE_INVALID',
      'Source archive did not contain any extractable files',
    );
  }

  // Synthesize missing parent directory entries owned by unprivileged UID/GID so Docker
  // never auto-creates intermediate folders as root:root during PUT /archive.
  const dirPaths = new Set<string>(
    parsed.entries.filter((e) => e.type === 'directory').map((e) => e.path),
  );
  const synthesizedDirs: SanitizedArchiveEntry[] = [];
  for (const entry of parsed.entries) {
    const segments = entry.path.split('/');
    const depth = entry.type === 'directory' ? segments.length : segments.length - 1;
    for (let i = 1; i <= depth; i += 1) {
      const dirPath = segments.slice(0, i).join('/');
      if (!dirPaths.has(dirPath)) {
        dirPaths.add(dirPath);
        synthesizedDirs.push({
          path: dirPath,
          type: 'directory',
          mode: 0o755,
          content: Buffer.alloc(0),
        });
      }
    }
  }

  const orderedEntries: SanitizedArchiveEntry[] = [
    ...parsed.entries.filter((e) => e.type === 'directory'),
    ...synthesizedDirs,
    ...parsed.entries.filter((e) => e.type === 'file'),
  ].sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }
    return a.path.localeCompare(b.path);
  });

  const tarBuffer = buildCanonicalUstarTar(orderedEntries, {
    uid: options.uid,
    gid: options.gid,
  });

  const fileCount = orderedEntries.filter((e) => e.type === 'file').length;
  return {
    tarBuffer,
    fileCount,
    totalExtractedBytes: parsed.totalBytes,
  };
}

function validateOutputFilesAndSummarize(
  tarBuffer: Buffer,
  options: InspectOutputArchiveOptions,
): {
  readonly fileEntries: SanitizedArchiveEntry[];
  readonly summary: InspectedBuildOutputSummary;
} {
  const parsed = parseValidatedTarBuffer(tarBuffer, {
    stripRootSegment: false,
    maxFiles: options.maxOutputFiles,
    maxBytes: options.maxOutputBytes,
    errorCode: 'BUILD_OUTPUT_INVALID',
    limitExceededCode: 'BUILD_OUTPUT_LIMIT_EXCEEDED',
  });

  const fileEntries = parsed.entries
    .filter((entry) => entry.type === 'file')
    .sort((a, b) => a.path.localeCompare(b.path));

  if (fileEntries.length === 0) {
    throw new ArchiveSecurityError(
      'BUILD_OUTPUT_INVALID',
      'Configured output directory did not contain any output files',
    );
  }

  const manifestHash = crypto.createHash('sha256');
  for (const file of fileEntries) {
    const fileHash = crypto.createHash('sha256').update(file.content).digest('hex');
    manifestHash.update(`${file.path}:${file.content.length}:${fileHash}\n`);
  }

  return {
    fileEntries,
    summary: {
      directory: options.outputDirectory,
      fileCount: fileEntries.length,
      totalBytes: parsed.totalBytes,
      digestSha256: manifestHash.digest('hex'),
    },
  };
}

/**
 * Validates build output copied from the disposable container via Docker archive API.
 * Rejects path traversal, symlinks/hardlinks/devices, excessive file counts, and excessive bytes.
 */
export function inspectSandboxOutputTar(
  tarBuffer: Buffer,
  options: InspectOutputArchiveOptions,
): InspectedBuildOutputSummary {
  return validateOutputFilesAndSummarize(tarBuffer, options).summary;
}

/**
 * Validates build output tar and repacks regular files into a canonical gzipped USTAR archive
 * ready for private artifact storage, enforcing compressed size caps and computing its SHA-256 digest.
 */
export async function inspectAndPackSandboxOutputArtifact(
  tarBuffer: Buffer,
  options: InspectOutputArchiveOptions & { readonly maxArtifactBytes: number },
): Promise<PackedBuildArtifactResult> {
  const { fileEntries, summary } = validateOutputFilesAndSummarize(tarBuffer, options);
  const canonicalTar = buildCanonicalUstarTar(fileEntries, { uid: 0, gid: 0 });
  const tarGzBuffer = await new Promise<Buffer>((resolve, reject) => {
    zlib.gzip(canonicalTar, (err, compressed) => {
      if (err) {
        reject(new ArchiveSecurityError('BUILD_OUTPUT_INVALID', 'Failed compressing build output archive'));
        return;
      }
      resolve(compressed);
    });
  });

  if (tarGzBuffer.length > options.maxArtifactBytes) {
    throw new ArchiveSecurityError(
      'BUILD_OUTPUT_LIMIT_EXCEEDED',
      `Compressed build artifact exceeds maximum configured size (${options.maxArtifactBytes} bytes)`,
    );
  }

  const sha256Digest = crypto.createHash('sha256').update(tarGzBuffer).digest('hex');
  return {
    summary,
    tarGzBuffer,
    artifactBytes: tarGzBuffer.length,
    sha256Digest,
  };
}
