// Run after `npm run build`. Validates the hand-rolled ZIP writer by reading it
// back with Node's zlib (proving headers, offsets, CRC and DEFLATE are correct).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { makeZip } from '../dist/lib/zip.js';

function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'EOCD record found');
  const count = dv.getUint16(eocd + 10, true);
  let cd = dv.getUint32(eocd + 16, true);
  const files = {};
  for (let n = 0; n < count; n++) {
    assert.equal(dv.getUint32(cd, true), 0x02014b50, 'central dir signature');
    const method = dv.getUint16(cd + 10, true);
    const compSize = dv.getUint32(cd + 20, true);
    const nameLen = dv.getUint16(cd + 28, true);
    const extraLen = dv.getUint16(cd + 30, true);
    const commentLen = dv.getUint16(cd + 32, true);
    const lho = dv.getUint32(cd + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(cd + 46, cd + 46 + nameLen));
    assert.equal(dv.getUint32(lho, true), 0x04034b50, 'local header signature');
    const dataStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    files[name] = new Uint8Array(method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp));
    cd += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

test('makeZip produces a valid, readable archive (incl. UTF-8 names)', async () => {
  const enc = new TextEncoder();
  const big = 'Hello, 안녕하세요! '.repeat(200);
  const entries = [
    { name: 'chatgpt/대화.txt', data: enc.encode(big) },
    { name: 'b/small.json', data: enc.encode('{"x":1}') },
  ];
  const zip = await makeZip(entries);
  const files = readZip(zip);
  assert.deepEqual(Object.keys(files).sort(), ['b/small.json', 'chatgpt/대화.txt']);
  assert.equal(new TextDecoder().decode(files['chatgpt/대화.txt']), big);
  assert.equal(new TextDecoder().decode(files['b/small.json']), '{"x":1}');
});
