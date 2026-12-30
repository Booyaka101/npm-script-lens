'use strict';
const zlib = require('node:zlib');

function ustarHeader(name, size, type = '0') {
  const buf = Buffer.alloc(512);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length > 100) {
    const slash = nameBuf.lastIndexOf(0x2f, 155);
    if (slash < 0 || nameBuf.length - slash - 1 > 100) {
      throw new Error(`ustar path too long: ${name}`);
    }
    nameBuf.copy(buf, 345, 0, slash);
    nameBuf.copy(buf, 0, slash + 1);
  } else {
    nameBuf.copy(buf, 0);
  }
  buf.write('0000644\0', 100);
  buf.write('0000000\0', 108);
  buf.write('0000000\0', 116);
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  buf.write('00000000000\0', 136);
  buf.write('        ', 148);
  buf[156] = type.charCodeAt(0);
  buf.write('ustar\0', 257, 'binary');
  buf.write('00', 263);
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return buf;
}

function makeTgzEntries(entries) {
  const parts = [];
  for (const [name, content, type = '0'] of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    parts.push(ustarHeader(name, data.length, type));
    parts.push(data);
    const rem = data.length % 512;
    if (rem) parts.push(Buffer.alloc(512 - rem));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

function makeTgz(entries) {
  return Promise.resolve(makeTgzEntries(Object.entries(entries)));
}

module.exports = { makeTgz, makeTgzEntries };
