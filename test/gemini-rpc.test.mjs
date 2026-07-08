// Run after `npm run build`. Validates the Gemini batchexecute parser against
// the real response shape (turn[2][0][0] = user, turn[3][0][0][1][0] = model).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGeminiConversation, decodeBatchExecute } from '../dist/lib/gemini-rpc.js';

// Build a batchexecute response envelope around a data payload.
function makeResp(data) {
  const payload = JSON.stringify(data);
  const chunk = JSON.stringify([['wrb.fr', 'hNvQHb', payload, null, null, null, 'generic']]);
  // Deliberately WRONG length prefix — the decoder must ignore it (bracket match).
  return ")]}'\n\n7\n" + chunk + '\n';
}

const turn = (u, m) => [
  ['c_1', 'r_1'],
  ['c_1', 'r_1', 'rc_1'],
  [[u, null, null, null, [[]]], 2, 1, 0, 'id', 0],
  [[['rc_x', [m]]]],
];

test('gemini: parses turns via the exact index paths', () => {
  const resp = makeResp([[turn('hello', 'hi there'), turn('날씨 알려줘', 'http://googleusercontent.com/card_content/0\n맑음')]]);
  const conv = parseGeminiConversation(resp, { id: 'abc', title: 'T', url: 'u' });
  assert.ok(conv);
  assert.equal(conv.provider, 'gemini');
  assert.equal(conv.source, 'network');
  assert.deepEqual(conv.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(conv.messages[0].content, 'hello');
  assert.equal(conv.messages[1].content, 'hi there');
  assert.equal(conv.messages[2].content, '날씨 알려줘');
  assert.equal(conv.messages[3].content, '맑음'); // card_content prefix stripped
});

test('gemini: decoder ignores the byte-length prefix (multibyte safe)', () => {
  const payloads = decodeBatchExecute(makeResp([[turn('안녕하세요 여러분 반갑습니다', '네 반갑습니다 오늘 날씨는')]]));
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].rpcid, 'hNvQHb');
});

test('gemini: returns null when there are no turns', () => {
  assert.equal(parseGeminiConversation(")]}'\n\n5\n[[\"wrb.fr\",\"hNvQHb\",\"[[]]\",null,null,null,\"generic\"]]", { id: 'x', title: '', url: '' }), null);
});
