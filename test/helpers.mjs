import { deflateRawSync } from "node:zlib";

// Minimal FIT writer: one definition per message. fields: [num, baseType, size, value][]
export function fit(messages) {
  const out = [];
  const bytes = (v, size, base) => {
    if (base === 0x07) { const b = new TextEncoder().encode(v); return [...b, ...new Array(size - b.length).fill(0)]; }
    const r = []; let x = v; for (let i = 0; i < size; i++) { r.push(x & 0xff); x = Math.floor(x / 256); } return r;
  };
  for (const [global, fields] of messages) {
    out.push(0x40, 0, 0, global & 0xff, global >> 8, fields.length, ...fields.flatMap(([n, b, s]) => [n, s, b]));
    out.push(0x00, ...fields.flatMap(([, b, s, v]) => bytes(v, s, b)));
  }
  const head = [14, 0x10, 0, 0, ...bytes(out.length, 4, 0x86), 0x2e, 0x46, 0x49, 0x54, 0, 0];
  return new Uint8Array([...head, ...out, 0, 0]).buffer;
}

export function zip(name, data) {
  const n = Buffer.from(name), raw = Buffer.from(data), z = deflateRawSync(raw);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(z.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(z.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + z.length, 16);
  const all = Buffer.concat([local, n, z, cd, n, end]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.length);
}
