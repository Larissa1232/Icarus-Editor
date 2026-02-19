/* eslint-disable no-control-regex */

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function readU32LE(buf, off) {
  if (off < 0 || off + 4 > buf.length) return null;
  return buf.readUInt32LE(off);
}

function looksUtf16le(buf, off) {
  const end = clamp(off + 64, 0, buf.length);
  let pairs = 0;
  let zeros = 0;
  for (let i = off; i + 1 < end; i += 2) {
    pairs++;
    if (buf[i + 1] === 0x00) zeros++;
  }
  return pairs > 6 && zeros / pairs > 0.6;
}

function readNullTerminatedString(buf, off, encoding) {
  if (off == null || off < 0 || off >= buf.length) return '';

  if (encoding === 'utf16le') {
    let end = off;
    // find 0x00 0x00
    while (end + 1 < buf.length) {
      if (buf[end] === 0x00 && buf[end + 1] === 0x00) break;
      end += 2;
    }
    if (end + 1 >= buf.length) return '';
    return buf.subarray(off, end).toString('utf16le');
  }

  // default: utf8
  let end = off;
  while (end < buf.length && buf[end] !== 0x00) end++;
  if (end >= buf.length) return '';
  return buf.subarray(off, end).toString('utf8');
}

function scoreKey(str) {
  const s = String(str ?? '');
  if (!s) return 0;
  const trimmed = s.trim();
  if (!trimmed) return 0;
  if (trimmed.length > 200) return 0;

  // common item ids are ASCII with underscores
  let ascii = 0;
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) ascii++;
  }
  const ratio = ascii / trimmed.length;
  if (ratio < 0.8) return 1;

  if (/^[a-z0-9_\-.]+$/i.test(trimmed)) return 6;
  if (/^[\w\-. ]+$/i.test(trimmed)) return 4;
  return 2;
}

function tryDetectFormat(buffer, headerSize) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.length < headerSize + 4) return null;

  const magic = buffer.subarray(0, 4).toString('ascii');
  const entryCount = readU32LE(buffer, 4);
  if (!entryCount || entryCount > 5_000_000) return null;

  const tableStart = headerSize;
  const offsetsPerEntry = 5;
  const tableLen = entryCount * offsetsPerEntry * 4;
  if (tableStart + tableLen >= buffer.length) return null;

  const stringDataStart = tableStart + tableLen;

  // read offsets
  let minRaw = Number.POSITIVE_INFINITY;
  let maxRaw = 0;

  const totalOffsets = entryCount * offsetsPerEntry;
  for (let i = 0; i < totalOffsets; i++) {
    const v = buffer.readUInt32LE(tableStart + i * 4);
    if (v < minRaw) minRaw = v;
    if (v > maxRaw) maxRaw = v;
  }

  // base candidates: absolute offsets (0) or relative to stringDataStart
  const bases = [0, stringDataStart];

  let best = null;

  for (const offsetBase of bases) {
    // pick encoding guess using min offset
    const probeOff = offsetBase + minRaw;
    const encoding = looksUtf16le(buffer, probeOff) ? 'utf16le' : 'utf8';

    let score = 0;
    const sample = Math.min(30, entryCount);
    for (let i = 0; i < sample; i++) {
      const keyOffRaw = buffer.readUInt32LE(tableStart + i * offsetsPerEntry * 4);
      const keyOff = offsetBase + keyOffRaw;
      if (keyOff < stringDataStart || keyOff >= buffer.length) continue;
      const key = readNullTerminatedString(buffer, keyOff, encoding);
      score += scoreKey(key);
    }

    // quick sanity: string region should start after table; with absolute offsets, minRaw should be >= stringDataStart
    // with relative offsets, minRaw should be small.
    const minAbs = offsetBase + minRaw;
    if (minAbs < stringDataStart || minAbs >= buffer.length) continue;

    if (!best || score > best.score) {
      best = {
        magic,
        entryCount,
        headerSize,
        tableStart,
        stringDataStart,
        offsetsPerEntry,
        offsetBase,
        encoding,
        score,
        originalHeader: buffer.subarray(0, tableStart)
      };
    }
  }

  if (!best) return null;
  if (best.score < 20) return null;
  return best;
}

class SxbParser {
  /**
   * Parses an SXB string table into entries + format metadata.
   *
   * Returns:
   * - format: information required to rebuild with the same layout
   * - entries: array in file order
   * - table: lookup by lowercased key
   *
   * @param {Buffer} buffer
   */
  parse(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

    const headerSizes = [8, 12, 16, 20, 24, 28, 32];
    let format = null;
    for (const hs of headerSizes) {
      const f = tryDetectFormat(buf, hs);
      if (f) {
        format = f;
        break;
      }
    }

    if (!format) {
      const magic = buf.subarray(0, 8).toString('hex');
      throw new Error(`Unsupported SXB format (magic=${magic})`);
    }

    const entries = [];
    const table = Object.create(null);

    for (let i = 0; i < format.entryCount; i++) {
      const base = format.tableStart + i * format.offsetsPerEntry * 4;
      const keyOffRaw = buf.readUInt32LE(base + 0);
      const koOffRaw = buf.readUInt32LE(base + 4);
      const enOffRaw = buf.readUInt32LE(base + 8);
      const jpOffRaw = buf.readUInt32LE(base + 12);
      const zhOffRaw = buf.readUInt32LE(base + 16);

      const key = readNullTerminatedString(buf, format.offsetBase + keyOffRaw, format.encoding);
      const korean = readNullTerminatedString(buf, format.offsetBase + koOffRaw, format.encoding);
      const eng = readNullTerminatedString(buf, format.offsetBase + enOffRaw, format.encoding);
      const jpn = readNullTerminatedString(buf, format.offsetBase + jpOffRaw, format.encoding);
      const chinese = readNullTerminatedString(buf, format.offsetBase + zhOffRaw, format.encoding);

      const entry = { key, korean, eng, jpn, chinese };
      entries.push(entry);
      if (key) table[String(key).toLowerCase()] = { korean, eng, jpn, chinese };
    }

    return {
      format: {
        magic: format.magic,
        headerSize: format.headerSize,
        tableStart: format.tableStart,
        stringDataStart: format.stringDataStart,
        entryCount: format.entryCount,
        offsetsPerEntry: format.offsetsPerEntry,
        offsetBase: format.offsetBase,
        encoding: format.encoding,
        headerBytesBase64: format.originalHeader.toString('base64')
      },
      entries,
      table
    };
  }

  /**
   * Builds an SXB buffer from a parsed structure (parse() return) and optional edits.
   * @param {{format: any, entries: Array<{key:string,korean:string,eng:string,jpn:string,chinese:string}>}} parsed
   */
  buildBuffer(parsed) {
    if (!parsed?.format || !Array.isArray(parsed.entries)) throw new Error('Invalid parsed SXB');

    const format = parsed.format;
    const entryCount = parsed.entries.length;
    const offsetsPerEntry = 5;

    const headerBytes = Buffer.from(String(format.headerBytesBase64 || ''), 'base64');
    const headerSize = format.headerSize;
    if (headerBytes.length !== headerSize) {
      throw new Error('SXB header size mismatch');
    }

    const tableStart = headerSize;
    const tableLen = entryCount * offsetsPerEntry * 4;
    const stringDataStart = tableStart + tableLen;

    const encoding = format.encoding === 'utf16le' ? 'utf16le' : 'utf8';
    const terminator = encoding === 'utf16le' ? Buffer.from([0x00, 0x00]) : Buffer.from([0x00]);

    /** @type {number[]} */
    const offsets = new Array(entryCount * offsetsPerEntry);

    const stringChunks = [];
    let cursor = stringDataStart;

    const offsetBase = Number(format.offsetBase) || 0;

    function pushString(str) {
      const b = Buffer.from(String(str ?? ''), encoding);
      const off = cursor - offsetBase;
      stringChunks.push(b, terminator);
      cursor += b.length + terminator.length;
      return off;
    }

    for (let i = 0; i < entryCount; i++) {
      const e = parsed.entries[i];
      offsets[i * offsetsPerEntry + 0] = pushString(e.key);
      offsets[i * offsetsPerEntry + 1] = pushString(e.korean);
      offsets[i * offsetsPerEntry + 2] = pushString(e.eng);
      offsets[i * offsetsPerEntry + 3] = pushString(e.jpn);
      offsets[i * offsetsPerEntry + 4] = pushString(e.chinese);
    }

    const stringsBuf = Buffer.concat(stringChunks);

    // Patch header: update entryCount at offset 4 if it looks like it.
    if (headerBytes.length >= 8) {
      const curCount = headerBytes.readUInt32LE(4);
      if (curCount === format.entryCount) {
        headerBytes.writeUInt32LE(entryCount, 4);
      }
    }

    // Patch header offsets if it references the old stringDataStart.
    const oldStringDataStart = Number(format.stringDataStart) || 0;
    for (let off = 0; off + 4 <= headerBytes.length; off += 4) {
      if (off === 4) continue; // count
      const v = headerBytes.readUInt32LE(off);
      if (v === oldStringDataStart) headerBytes.writeUInt32LE(stringDataStart, off);
    }

    const tableBuf = Buffer.allocUnsafe(tableLen);
    for (let i = 0; i < offsets.length; i++) {
      tableBuf.writeUInt32LE(offsets[i] >>> 0, i * 4);
    }

    return Buffer.concat([headerBytes, tableBuf, stringsBuf]);
  }

  /**
   * Applies edits to a parsed entry list (in place).
   *
   * @param {Array<{key:string,korean:string,eng:string,jpn:string,chinese:string}>} entries
   * @param {Record<string, Partial<{korean:string,eng:string,jpn:string,chinese:string}>>} edits
   */
  applyEdits(entries, edits) {
    if (!entries || !Array.isArray(entries)) return;
    const safeEdits = edits && typeof edits === 'object' ? edits : {};

    for (const e of entries) {
      const k = String(e?.key ?? '').toLowerCase();
      const patch = safeEdits[k];
      if (!patch) continue;
      if (patch.korean != null) e.korean = String(patch.korean);
      if (patch.eng != null) e.eng = String(patch.eng);
      if (patch.jpn != null) e.jpn = String(patch.jpn);
      if (patch.chinese != null) e.chinese = String(patch.chinese);
    }
  }
}

module.exports = {
  SxbParser
};
