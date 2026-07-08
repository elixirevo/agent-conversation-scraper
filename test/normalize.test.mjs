// Run after `npm run build` (imports the compiled output in dist/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatgpt } from '../dist/providers/chatgpt.js';
import { conversationToMarkdown } from '../dist/lib/to-markdown.js';

const CHATGPT_BODY = {
  conversation_id: 'abc123',
  title: 'Test chat',
  create_time: 1700000000,
  update_time: 1700000100,
  current_node: 'n2',
  mapping: {
    root: { id: 'root', message: null, parent: null, children: ['n1'] },
    n1: {
      id: 'n1', parent: 'root', children: ['n2'],
      message: { id: 'n1', author: { role: 'user' }, create_time: 1700000000, content: { content_type: 'text', parts: ['Hello'] } },
    },
    n2: {
      id: 'n2', parent: 'n1', children: [],
      message: { id: 'n2', author: { role: 'assistant' }, create_time: 1700000050, content: { content_type: 'text', parts: ['Hi there'] }, metadata: { model_slug: 'gpt-5' } },
    },
  },
};

test('chatgpt: linearizes the active path from current_node', () => {
  const conv = chatgpt.parseConversation(CHATGPT_BODY, { pageUrl: 'https://chatgpt.com/c/abc123', origin: 'https://chatgpt.com' });
  assert.ok(conv);
  assert.equal(conv.conversationId, 'abc123');
  assert.equal(conv.title, 'Test chat');
  assert.equal(conv.model, 'gpt-5');
  assert.equal(conv.messages.length, 2);
  assert.deepEqual(conv.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(conv.messages[0].content, 'Hello');
  assert.equal(conv.messages[1].content, 'Hi there');
  assert.equal(conv.source, 'network');
});

test('chatgpt: hidden and empty nodes are dropped', () => {
  const body = structuredClone(CHATGPT_BODY);
  body.mapping.n2.message.metadata.is_visually_hidden_from_conversation = true;
  const conv = chatgpt.parseConversation(body, { pageUrl: 'https://chatgpt.com/c/abc123', origin: 'https://chatgpt.com' });
  assert.equal(conv.messages.length, 1);
});

test('markdown: renders a header and each message', () => {
  const conv = chatgpt.parseConversation(CHATGPT_BODY, { pageUrl: 'https://chatgpt.com/c/abc123', origin: 'https://chatgpt.com' });
  const md = conversationToMarkdown(conv);
  assert.match(md, /# Test chat/);
  assert.match(md, /User/);
  assert.match(md, /Hi there/);
});
