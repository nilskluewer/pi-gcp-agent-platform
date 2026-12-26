import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeSearch } from '../extensions/gcp-agent-platform/search/index.ts';
import { claudeResult, geminiResult } from '../extensions/gcp-agent-platform/search/providers.ts';

const haiku = 'claude-haiku-5-5';
const hydrogen = 'gemini-4-hydrogen';
const helium = 'gemini-helium';
const claude = { provider: 'anthropic-vertex', id: haiku };
const gemini = { provider: 'google-vertex', id: hydrogen };
const url = 'https://www.rfc-editor.org/info/rfc9110';
const source = {url, title: 'HTTP Semantics'};
const catalog = (...ids) => Response.json({publisherModels: ids.map(name => ({name}))});
const query = 'When was RFC 9110 published?';
const claudeReply = {
  stop_reason: 'end_turn',
  content: [
    {type:'text', text:'I will look it up.'},
    {type:'server_tool_use', name:'web_search', input:{query}},
    {type:'web_search_tool_result', content:[{type:'web_search_result', ...source, encrypted_content:'secret'}]},
    {type:'text', text:'June 2022.', citations:[{type:'web_search_result_location', ...source, encrypted_index:'secret'}]},
  ],
  usage: {input_tokens:125, output_tokens:12, server_tool_use:{web_search_requests:1}},
};
const geminiReply = {
  candidates:[{
    finishReason:'STOP', content:{parts:[{thought:true, text:'secret'}, {text:'June 2022.'}]},
    groundingMetadata:{webSearchQueries:['RFC 9110', 'RFC Editor'],
      groundingChunks:[{web:{uri:url,title:source.title}},{web:{uri:'https://uncited.example/'}}],
      groundingSupports:[{groundingChunkIndices:[0,0]}], searchEntryPoint:{renderedContent:'secret'}},
  }],
  usageMetadata:{promptTokenCount:11,candidatesTokenCount:9,thoughtsTokenCount:3},
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-vertex-search-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'google-vertex-search.json');
  const requests = [], dialogs = [], errors = [];
  const tools = new Map();
  const pi = {registerTool: tool => tools.set(tool.name,tool)};
  const headers = async () => ({Authorization:'Bearer fake', 'X-Goog-User-Project':'demo-project'});
  const target = {
    access:{kind:'vertex',project:'demo-project',location:'eu',headers},
    billingLabels:{app:'pi'}, geminiHeaders:{'x-test':'google'}, claudeHeaders:{'X-Vertex-AI-Labels':'test'},
  };
  const search = nativeSearch(pi, path);
  const ctx = {mode:'rpc', model:undefined};
  const edit = async (...answers) => {
    ctx.ui = {
      select: async (title, items) => {
        dialogs.push({title,items});
        const answer = answers.shift();
        if (!answer) return undefined;
        const choice = items.find(item => item.startsWith(answer));
        assert.ok(choice, `Missing ${answer} in ${items}`);
        return choice;
      },
      confirm: async (title, message) => {
        dialogs.push({title,message});
        const answer = answers.shift();
        assert.equal(typeof answer,'boolean');
        return answer;
      },
      notify: message => errors.push(message),
    };
    await search.row(ctx).edit();
    assert.deepEqual(answers, []);
  };
  const network = t.mock.method(globalThis,'fetch',async (input, init) => {
    const u = new URL(input);
    requests.push({url:u,init});
    if (!init.body) return u.pathname.includes('/anthropic/') ? catalog(haiku) : catalog(hydrogen, helium);
    return Response.json(u.pathname.endsWith(':rawPredict') ? claudeReply : geminiReply);
  });
  const tool = () => tools.get('gcp_web_search');
  const execute = (handle = tool(), signal) => handle.execute('id', {query}, signal, undefined, ctx);
  const select = model => { ctx.model = model; search.onModel(model); };
  return {search, pi, path, target, tool, execute, select, edit, ctx, dialogs, requests, errors, network};
}

test('Claude opt-in, test consent, custom limit, citation filtering, reload and offline disable', async t => {
  const f = fixture(t);
  f.search.sync(f.target);
  assert.equal(f.tool(), undefined);
  await f.edit('Select Claude', haiku, false);
  assert.equal(f.tool(), undefined);
  assert.ok(f.dialogs.some(d => d.message?.includes('third parties')));
  await f.edit('Select Claude', haiku, true, 'Claude search limit', '1', 'Test search', false, 'Back');
  assert.deepEqual(f.errors, []);
  assert.ok(f.requests.every(r => !r.init.body));
  assert.equal(f.tool().exposure, 'direct');
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(f.path)), {'demo-project/eu':{model:haiku,maxUses:1}});
  await f.edit('Test search', true, 'Back', 'Back');
  assert.ok(f.dialogs.some(d => d.title.includes('Cited search result') && d.title.includes('June 2022')));
  const {url:u, init} = f.requests.at(-1);
  assert.equal(u.href,'https://aiplatform.eu.rep.googleapis.com/v1/projects/demo-project/locations/eu/publishers/anthropic/models/claude-haiku-5-5:rawPredict');
  assert.equal(init.redirect,'error');
  assert.equal(init.headers.Authorization,'Bearer fake');
  assert.equal(init.headers['X-Vertex-AI-Labels'],'test');
  const body = JSON.parse(init.body);
  assert.equal(body.anthropic_version, 'vertex-2023-10-16');
  assert.equal(body.model, undefined);
  assert.deepEqual(body.tools, [{type:'web_search_20250305',name:'web_search',max_uses:1}]);
  assert.equal(body.messages.length,1);
  const reloaded = nativeSearch(f.pi, f.path);
  reloaded.sync(f.target);
  f.ctx.model = {provider:'openai-codex',id:'unrelated'};
  const handle = f.tool();
  const result = await f.execute();
  assert.deepEqual(result.details.sources,[source]);
  assert.deepEqual(result.details.usage,{inputTokens:125,outputTokens:12,searchRequests:1});
  assert.match(result.content[0].text,/June 2022\. \[1\]/);
  assert.doesNotMatch(JSON.stringify(result),/secret|Bearer|look it up/);
  const count = f.requests.length;
  const answers = ['Off','Back'];
  await reloaded.row({...f.ctx,ui:{select:async () => answers.shift()}}).edit();
  assert.equal(f.tool().exposure,'hidden');
  await assert.rejects(f.execute(handle),/disabled/);
  await assert.rejects(f.execute(),/disabled/);
  assert.equal(f.requests.length,count);
});

test('Gemini selection uses the regional paginated catalog and reports cited links and separate query counts', async t => {
  const f = fixture(t);
  f.search.sync({...f.target,access:{...f.target.access,location:'global'}});
  f.network.mock.mockImplementationOnce(async input => {
    assert.equal(new URL(input).pathname, '/v1beta1/publishers/google/models');
    return Response.json({publisherModels:[{name:'gemini-nano-banana-3'}, {name:'gemini-4-neon',deprecated:true},
      {name:'gemini-3.8-flash-tts'}, {name:haiku}, {name:'gemini-decision-2'}], nextPageToken:'next'});
  });
  await f.edit('Select Gemini', helium, true);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.dialogs[1].items,[hydrogen,helium]);
  assert.equal(f.requests[0].url.searchParams.get('pageToken'),'next');
  const result = await f.execute();
  const {url:u,init} = f.requests.at(-1);
  assert.equal(u.href, 'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models/gemini-helium:generateContent');
  const body = JSON.parse(init.body);
  assert.deepEqual(body.contents,[{role:'user',parts:[{text:query}]}]);
  assert.deepEqual(body.tools,[{googleSearch:{}}]);
  assert.deepEqual(body.labels,{app:'pi'});
  assert.equal(init.headers['x-test'],'google');
  assert.equal(init.headers['X-Vertex-AI-Labels'],undefined);
  assert.equal(init.headers['X-Goog-Api-Key'],undefined);
  assert.deepEqual(result.details.sources,[source]);
  assert.deepEqual(result.details.usage,{inputTokens:11,outputTokens:12,searchQueries:2});
  assert.doesNotMatch(JSON.stringify(result), /secret|uncited/);
});

test('follow mode only exposes matching Vertex chat models and isolates each project and location', async t => {
  const f = fixture(t);
  f.search.sync(f.target);
  await f.edit('Follow active',true);
  assert.equal(f.tool(),undefined);
  assert.equal(f.requests.length,0);
  f.select(claude);
  const old = f.tool();
  assert.equal((await f.execute()).details.model,haiku);
  f.select(gemini);
  await assert.rejects(f.execute(old),/settings changed/);
  assert.equal((await f.execute()).details.model,hydrogen);
  for (const model of [{...gemini,provider:'google'}, {...claude,provider:'anthropic'}, {...gemini,id:haiku}, undefined]) {
    f.select(model);
    assert.equal(f.tool().exposure,'hidden');
    await assert.rejects(f.execute(),/disabled/);
  }
  f.select(claude);
  for (const change of [{location:'global'},{project:'other-project'}]) {
    f.search.sync({...f.target,access:{...f.target.access,...change}});
    assert.equal(f.tool().exposure,'hidden');
    await f.edit('Follow active',true);
    await assert.rejects(f.execute(old),/settings changed/);
  }
  assert.ok(f.requests.every(r => r.url.host === 'aiplatform.eu.rep.googleapis.com'));
  f.search.sync(f.target);
  assert.equal(f.tool().exposure,'direct');
  assert.equal((await f.execute()).details.location,'eu');
});

test('cancellation and catalog deadlines interrupt a stalled token refresh', {timeout: 2000}, async t => {
  const f = fixture(t);
  f.target.access.headers = () => new Promise(() => {});
  f.search.sync(f.target);
  f.select(claude);
  await f.edit('Follow active',true);
  const controller = new AbortController();
  const call = f.execute(f.tool(),controller.signal);
  controller.abort();
  await assert.rejects(call, {name:'AbortError'});
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout', ms => timeout(ms === 15000 ? 5 : ms));
  const keepAlive = setTimeout(() => {}, 2500);
  try { await assert.rejects(f.execute(), {name:'TimeoutError'}); }
  finally { clearTimeout(keepAlive); }
  assert.equal(f.network.mock.callCount(),0);
});

test('cancellation and disabling from another session while OAuth resolves prevent transmission', async t => {
  const f = fixture(t);
  f.search.sync(f.target);
  await f.edit('Select Claude',haiku,true);
  const count = f.network.mock.callCount();
  await assert.rejects(f.execute(f.tool(),AbortSignal.abort()),/abort/i);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.target.access.headers = async () => { started.resolve(); return pending.promise; };
  const call = f.execute();
  await started.promise;
  writeFileSync(f.path,'{}');
  pending.resolve({Authorization:'Bearer fake'});
  await assert.rejects(call,/settings changed/);
  assert.equal(f.network.mock.callCount(),count);
});

test('catalog mismatch, quota and policy denials never fall back, retry or leak raw errors', async t => {
  const f = fixture(t);
  f.search.sync(f.target);
  f.select(claude);
  await f.edit('Follow active',true);
  f.network.mock.mockImplementationOnce(async () => catalog('claude-sonnet-5-5'));
  await assert.rejects(f.execute(),/not listed in eu/);
  assert.equal(f.network.mock.callCount(),1);
  await f.edit('Select Claude',haiku,true);
  for (const [status, message] of [[429,/429.*quota/],[400,/allowedPartnerModelFeatures/],[403,/VPC Service Controls/]]) {
    f.network.mock.mockImplementationOnce(async () => new Response('secret',{status}));
    const before = f.network.mock.callCount();
    await assert.rejects(f.execute(), error => {
      assert.match(error.message,message);
      assert.doesNotMatch(error.message,/secret/);
      return true;
    });
    assert.equal(f.network.mock.callCount(),before + 1);
  }
});

test('Gemini places references at UTF-8 byte offsets within visible parts only', () => {
  const reply = endIndex => geminiResult({usageMetadata:{},candidates:[{
    finishReason:'STOP', content:{parts:[{thought:true,text:'hidden'},{text:'Café. More.'}]},
    groundingMetadata:{groundingChunks:[{web:{uri:url}}],
      groundingSupports:[{segment:{partIndex:1,endIndex},groundingChunkIndices:[0,0]}]},
  }]});
  assert.equal(reply(6).answer,'Café. [1] More.');
  assert.equal(reply(6).outputTokens,undefined);
  for (const invalid of [4,100]) assert.throws(() => reply(invalid),/No cited/);
});

test('HTTP 200 without a completed, cited web answer is not a successful search', () => {
  const text = {type:'text',text:'From memory'};
  assert.throws(() => claudeResult({...claudeReply,content:[text]}),/did not run/);
  assert.throws(() => claudeResult({...claudeReply,stop_reason:'pause_turn'}),/paused/);
  assert.throws(() => claudeResult({...claudeReply,content:[{type:'web_search_tool_result',
    content:{type:'web_search_tool_result_error',error_code:'max_uses_exceeded'}},text]}),/limit/);
  assert.throws(() => claudeResult({...claudeReply,content:[claudeReply.content[2],text]}),/No cited/);
  assert.throws(() => geminiResult({}), /no answer/);
  assert.throws(() => geminiResult({candidates:[{...geminiReply.candidates[0],finishReason:undefined}]}), /complete/);
  assert.equal(claudeResult({...claudeReply,usage:{}}).searchRequests, undefined);
  assert.throws(() => claudeResult({...claudeReply,content:[{type:'web_search_tool_result',content:[]},claudeReply.content[3]]}), /did not run/);
  const c = geminiReply.candidates[0];
  assert.throws(() => geminiResult({candidates:[{...c, groundingMetadata:{webSearchQueries:['not enough']}}]}), /No cited/);
  assert.throws(() => geminiResult({candidates:[{...c, groundingMetadata:{...c.groundingMetadata,
    groundingChunks:[{web:{uri:'javascript:alert(1)'}}]}}]}),/No cited/);
});
