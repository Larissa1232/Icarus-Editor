const iconv = require('iconv-lite');

class BufferReader {
  /** @param {Buffer} buffer */
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  ensure(bytes) {
    if (this.offset + bytes > this.buffer.length) {
      throw new Error(`Unexpected EOF (need ${bytes} bytes at ${this.offset}, length ${this.buffer.length})`);
    }
  }

  i16() {
    this.ensure(2);
    const value = this.buffer.readInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  u8() {
    this.ensure(1);
    const value = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return value;
  }

  i32() {
    this.ensure(4);
    const value = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  f32() {
    this.ensure(4);
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return value;
  }

  bytes(length) {
    this.ensure(length);
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
}

class BinParser {
  constructor() {
    /** @type {any} */
    this.lastParsed = null;
  }

  /**
   * Expected BIN format (little-endian):
   * - int16 fieldCount
   * - repeated fieldCount times:
   *   - byte fieldType (0=float, 1=string)
   *   - byte nameLength
   *   - byte[nameLength] fieldName (EUC-KR)
   * - int16 recordCount
   * - int32[recordCount] offsets (relative to start of dataBuffer)
   * - int32 dataBufferSize
   * - byte[dataBufferSize] dataBuffer
   *
   * Record decoding assumption (based on fieldType only):
   * - float: float32 LE
   * - string: int16 byteLength + byte[byteLength] (EUC-KR)
   */
  parse(buffer) {
    const reader = new BufferReader(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));

    const fieldCount = reader.i16();
    if (fieldCount < 0 || fieldCount > 5000) throw new Error(`Invalid fieldCount: ${fieldCount}`);

    /** @type {{type: 0|1, name: string}[]} */
    const fields = [];
    for (let i = 0; i < fieldCount; i++) {
      const fieldType = reader.u8();
      const nameLength = reader.u8();
      const nameBytes = reader.bytes(nameLength);
      const name = iconv.decode(nameBytes, 'euc-kr');

      if (fieldType !== 0 && fieldType !== 1) {
        throw new Error(`Unknown fieldType ${fieldType} for field '${name}'`);
      }

      fields.push({ type: fieldType, name });
    }

    const recordCount = reader.i16();
    if (recordCount < 0 || recordCount > 2_000_000) throw new Error(`Invalid recordCount: ${recordCount}`);

    /** @type {number[][]} */
    const offsets = [];
    for (let r = 0; r < recordCount; r++) {
      /** @type {number[]} */
      const row = [];
      for (let f = 0; f < fieldCount; f++) {
        row.push(reader.i32());
      }
      offsets.push(row);
    }

    const dataBufferSize = reader.i32();
    if (dataBufferSize < 0 || dataBufferSize > reader.buffer.length) {
      throw new Error(`Invalid dataBufferSize: ${dataBufferSize}`);
    }

    const dataBuffer = reader.bytes(dataBufferSize);

    const records = [];
    for (let r = 0; r < recordCount; r++) {
      /** @type {Record<string, any>} */
      const recordObj = {};

      for (let f = 0; f < fields.length; f++) {
        const field = fields[f];
        const cellOffset = offsets[r][f];

        if (cellOffset < 0 || cellOffset >= dataBufferSize) {
          throw new Error(
            `Invalid cell offset at record ${r}, field ${f} ('${field.name}'): ${cellOffset} (size ${dataBufferSize})`
          );
        }

        if (field.type === 0) {
          if (cellOffset + 4 > dataBufferSize) {
            throw new Error(
              `Invalid float offset at record ${r}, field '${field.name}': ${cellOffset} (size ${dataBufferSize})`
            );
          }
          recordObj[field.name] = dataBuffer.readFloatLE(cellOffset);
        } else {
          let end = cellOffset;
          while (end < dataBufferSize && dataBuffer[end] !== 0) end++;
          if (end >= dataBufferSize) {
            throw new Error(
              `Unterminated string at record ${r}, field '${field.name}' starting at ${cellOffset} (size ${dataBufferSize})`
            );
          }

          const strBytes = dataBuffer.subarray(cellOffset, end);
          recordObj[field.name] = iconv.decode(strBytes, 'euc-kr');
        }
      }

      records.push(recordObj);
    }

    this.lastParsed = { fields, recordCount, offsets, dataBufferSize, records };
    return this.lastParsed;
  }

  toJSON(parsed = this.lastParsed) {
    if (!parsed) throw new Error('Nothing parsed yet');

    return {
      schema: {
        fields: parsed.fields.map((f) => ({
          name: f.name,
          type: f.type === 0 ? 'float' : 'string'
        }))
      },
      records: parsed.records
    };
  }
}

module.exports = {
  BinParser
};
