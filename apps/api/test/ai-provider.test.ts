import assert from 'node:assert/strict';
import test from 'node:test';
import { openAiClient } from '../src/ai/provider.js';

const transaction = { reference: 'selection-1', date: '2026-12-01', amountCents: -1234,
  currency: 'EUR', payee: 'Synthetic Market', memo: 'Synthetic produce', category: null };

test('OpenAI adapter uses only the official endpoint and disables stored responses', async () => {
  let captured: { url?: string; init?: RequestInit } = {};
  const client = openAiClient(async (input, init) => {
    captured = { url: String(input), init };
    return new Response(JSON.stringify({ output: [{ content: [{ type: 'output_text', text: 'Advice from selected data.' }] }] }), { status: 200 });
  });
  const answer = await client.explain('model-test', 'synthetic-key', 'Explain this purchase', [transaction]);
  assert.equal(answer, 'Advice from selected data.');
  assert.equal(captured.url, 'https://api.openai.com/v1/responses');
  const sent = JSON.parse(String(captured.init?.body));
  assert.equal(sent.store, false);
  assert.equal(sent.model, 'model-test');
  assert.equal(sent.input.includes('synthetic-key'), false);
  assert.match(String((captured.init?.headers as Record<string, string>).authorization), /^Bearer synthetic-key$/);
});

test('OpenAI adapter rejects malformed category response data', async () => {
  const client = openAiClient(async () => new Response(JSON.stringify({ output: [{ content: [
    { type: 'output_text', text: JSON.stringify({ proposals: [{ transactionRef: 'selection-1', categoryRef: 'category-1', confidence: 101, reason: 'Bad' }] }) },
  ] }] }), { status: 200 }));
  await assert.rejects(() => client.propose('model-test', 'synthetic-key', [transaction], [
    { reference: 'category-1', name: 'Groceries', group: 'Living' },
  ]), /invalid proposal data/);
});

test('OpenAI adapter rejects a response that has no text', async () => {
  const client = openAiClient(async () => new Response(JSON.stringify({ output: [] }), { status: 200 }));
  await assert.rejects(() => client.explain('model-test', 'synthetic-key', 'question', []), /no text/);
});
