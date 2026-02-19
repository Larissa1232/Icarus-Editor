const iconv = require('iconv-lite');

class BufferWriter {
  constructor() {
    /** @type {Buffer[]} */
    this.chunks = [];
    this.length = 0;
  }

  push(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    this.chunks.push(b);
    this.length += b.length;
  }

  i16(value) {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16LE(value, 0);
    this.push(b);
  }

  u8(value) {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(value, 0);
    this.push(b);
  }

  i32(value) {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(value, 0);
    this.push(b);
  }

  f32(value) {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatLE(value, 0);
    this.push(b);
  }

  bytes(value) {
    this.push(value);
  }

  concat() {
    return Buffer.concat(this.chunks, this.length);
  }
}

class BinWriter {
  /**
   * Builds a BIN buffer from the JSON shape produced by BinParser.toJSON():
   * {
   *   schema: { fields: [{name, type: 'float'|'string'}] },
   *   records: Array<Record<string, number|string>>
   * }
   *
   * Serialization assumption:
   * - float => float32 LE
  * - string => EUC-KR bytes + 0x00 terminator (no length prefix)
   */
  buildBuffer(json) {
    if (!json?.schema?.fields || !Array.isArray(json.schema.fields)) {
      throw new Error('Invalid json.schema.fields');
    }
    if (!Array.isArray(json.records)) {
      throw new Error('Invalid json.records');
    }

    const fields = json.schema.fields.map((f) => {
      const typeByte = f.type === 'float' ? 0 : f.type === 'string' ? 1 : null;
      if (typeByte === null) throw new Error(`Unknown field type: ${f.type}`);
      if (typeof f.name !== 'string' || !f.name.length) throw new Error('Field name must be a non-empty string');
      return { name: f.name, typeByte };
    });

    if (fields.length > 32767) throw new Error('Too many fields');
    if (json.records.length > 32767) throw new Error('Too many records (format uses int16 recordCount)');

    const dataChunks = [];
    /** @type {number[]} */
    const offsets = [];
    let dataLen = 0;

    for (const record of json.records) {
      offsets.push(dataLen);

      const recordChunks = [];
      let recordLen = 0;

      for (const field of fields) {
        const value = record?.[field.name];

        if (field.typeByte === 0) {
          const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? '').trim());
          const b = Buffer.allocUnsafe(4);
          b.writeFloatLE(Number.isFinite(n) ? n : 0, 0);
          recordChunks.push(b);
          recordLen += 4;
        } else {
          const s = value == null ? '' : String(value);
          const strBytes = iconv.encode(s, 'euc-kr');
          const zero = Buffer.allocUnsafe(1);
          zero.writeUInt8(0, 0);

          recordChunks.push(strBytes, zero);
          recordLen += strBytes.length + 1;
        }
      }

      dataChunks.push(Buffer.concat(recordChunks, recordLen));
      dataLen += recordLen;
    }

    const dataBuffer = Buffer.concat(dataChunks, dataLen);

    const writer = new BufferWriter();
    writer.i16(fields.length);

    for (const field of fields) {
      const nameBytes = iconv.encode(field.name, 'euc-kr');
      if (nameBytes.length > 255) throw new Error(`Field name too long (max 255 bytes EUC-KR): ${field.name}`);
      writer.u8(field.typeByte);
      writer.u8(nameBytes.length);
      writer.bytes(nameBytes);
    }

    writer.i16(json.records.length);
    for (const off of offsets) writer.i32(off);

    writer.i32(dataBuffer.length);
    writer.bytes(dataBuffer);

    return writer.concat();
  }
}

module.exports = {
  BinWriter
};
