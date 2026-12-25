import assert from 'node:assert/strict';
import { it } from 'node:test';
import { SearchError } from '../src/enrichment/search.js';
import { researchSection } from '../src/taxonomy/snapshots/provider.js';

const secret = 'synthetic-private-api-key';
const privateText = 'synthetic-private-provider-response';
const credentials = { read: async () => secret };
const url = 'https://example.org/catalog';
const scope = ['Cooling'];
const fan = { path: [...scope, 'Fans'], ru_path: ['Охлаждение', 'Вентиляторы'], source_url: url };

type Request = NonNullable<Parameters<typeof researchSection>[0]['request']>;
function run(request: Request, model = 'gpt-6-luna') {
  return researchSection({ credentials, anthropic: credentials, request }, model, url, scope);
}

async function expectDiagnostic(request: Request, patterns: RegExp[], model?: string) {
  await assert.rejects(run(request, model), error => {
    assert.ok(error instanceof SearchError, String(error));
    for (const pattern of patterns) assert.match(error.message, pattern);
    assert.ok(!error.message.includes(secret));
    assert.ok(!error.message.includes(privateText));
    return true;
  });
}

function output(result: unknown, sources = [url]) {
  return Response.json({ status: 'completed', output: [
    { type: 'web_search_call', status: 'completed', action: { sources: sources.map(url => ({ url })) } },
    { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] },
  ] });
}

it('reports a network transport code and a deadline without revealing raw errors', async () => {
  await expectDiagnostic(async () => {
    throw new TypeError(secret, { cause: Object.assign(new Error(privateText), { code: 'ECONNRESET' }) });
  }, [/Не удалось соединиться/i, /ECONNRESET/]);
  await expectDiagnostic(async () => {
    throw new DOMException(privateText, 'TimeoutError');
  }, [/истекло время ожидания/i]);
});

it('reports HTTP authentication, quota and unavailable model failures without exposing response bodies', async () => {
  const failures = [
    { status: 401, code: 'invalid_api_key', patterns: [/HTTP 401/, /ключ/i] },
    { status: 429, code: 'rate_limit_exceeded', patterns: [/HTTP 429/, /лимит|квот|баланс/i] },
    { status: 404, code: 'model_not_found', patterns: [/HTTP 404/, /модел/i] },
  ];
  for (const { status, code, patterns } of failures) {
    await expectDiagnostic(async () => Response.json({ error: { code, message: privateText + secret } }, { status }), patterns);
  }
});

it('reports unreadable responses and exhausted output limits from both providers', async () => {
  await expectDiagnostic(async () => new Response(privateText + secret, { status: 200 }), [/Не удалось прочитать ответ/i]);
  await expectDiagnostic(async () => Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }), [/лимит[а]? длины ответа/i]);
  await expectDiagnostic(async () => Response.json({ stop_reason: 'max_tokens', content: [] }), [/лимит[а]? длины ответа/i], 'claude-haiku-5-5');
});

it('reports the schema field of invalid results without exposing model-provided values', async () => {
  await expectDiagnostic(async () => output({ scope, complete: false, coverage: 42, nodes: [fan] }),
    [/не соответствует формату/i, /coverage/]);
  await expectDiagnostic(async () => output({ scope, complete: false, coverage: privateText, nodes: [{ ...fan, source_url: secret }] }),
    [/не соответствует формату/i, /nodes\.0\.source_url/]);
});

it('ignores malformed citation URLs while accepting valid observed pages', async () => {
  const result = await run(async () => output({ scope, complete: true, coverage: 'Ветвь изучена.', nodes: [fan] },
    ['https://[', 'not a url', 'https://elsewhere.example/', url]));
  assert.deepEqual(result.nodes, [fan]);
  assert.equal(result.complete, true);
});
