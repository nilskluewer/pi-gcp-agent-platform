import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initTheme, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { capabilities } from '../extensions/gcp-agent-platform/capabilities.ts';
import { discover, endpoint, regionalModels } from '../extensions/gcp-agent-platform/catalog.ts';
import { imageRequest, readImages, decisionRequest, readDecisions } from '../extensions/gcp-agent-platform/google-models.ts';

const headers = async () => ({Authorization:'Bearer fake'});
const eu = { kind:'vertex', project:'demo-project', location:'eu', headers };
const matrix = `<table><thead><tr><th></th><th>USA (us)</th><th>European Union<br>(eu)</th></tr></thead>
<tbody><tr><td>Model <code>(gemini-decision-73)</code></td><td></td><td aria-label="Supported"></td></tr>
<tr><td>(gemini-decision-88)</td><td aria-label="Supported"></td><td></td></tr>
<tr><td>(gemini-9.9-flash-image)</td><td></td><td aria-label="Supported"></td></tr>
<tr><td>(gemini-nano-banana-9)</td><td></td><td aria-label="Supported"></td></tr>
<tr><td>(gemini-nano-banana-99)</td><td aria-label="Supported"></td><td></td></tr></tbody></table>`;
const regionalDecisions = (html,location) => regionalModels(html,location,'classifier');
const selected = 'gemini-9.9-flash-image';
const mockImage = { candidates:[{content:{parts:[{thought:true,text:'hidden'},{inlineData:{data:'aGVsbG8=',mimeType:'image/png'}}]}}],
  usageMetadata:{ promptTokenCount:10, candidatesTokenCount:100, candidatesTokensDetails:[{modality:'IMAGE',tokenCount:100}] } };

test('regions follow explicit support cells, not adjacent columns; fail closed on format changes', () => {
  assert.deepEqual(regionalDecisions(matrix,'eu').map(m=>m.id),['gemini-decision-73']);
  assert.deepEqual(regionalDecisions(matrix,'us').map(m=>m.id),['gemini-decision-88']);
  assert.throws(()=>regionalDecisions(matrix,'global'),/No fallback/);
  assert.throws(()=>regionalDecisions('broken','eu'),/No fallback/);
  assert.throws(()=>endpoint({...eu, location:'eu/../../global'}, {id:selected,kind:'image'}), /location/);
  assert.equal(endpoint(eu,{kind:'classifier',id:'gemini-decision-73'}),
    'https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/demo-project/locations/eu/decisions');
});

test('matrix never receives credentials or user input, and catalog discovery sees future releases', async t => {
  const fetch = t.mock.method(globalThis,'fetch',async (url,options)=>{
    const u = new URL(url);
    if (u.hostname==='docs.cloud.google.com') {
      assert.equal(options.headers,undefined);
      assert.equal(options.body,undefined);
      assert.doesNotMatch(u.href,/demo-project/);
      return new Response(matrix);
    }
    assert.equal(u.hostname,'aiplatform.eu.rep.googleapis.com');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer fake');
    return Response.json(u.searchParams.has('pageToken') ? {publisherModels:[{name:`publishers/google/models/${selected}`}]} : {
      nextPageToken:'next',publisherModels:[{name:'gemini-9-chat'},{name:'gemini-nano-banana-9'},{name:'gemini-nano-banana-99'}, {name:'gemini-legacy-image',launchStage:'DEPRECATED'}]});
  });
  assert.equal((await discover(eu,'classifier'))[0].id,'gemini-decision-73');
  assert.deepEqual((await discover(eu,'image')).map(m=>m.id).sort(),[selected,'gemini-nano-banana-9']);
  assert.equal(fetch.mock.callCount(),4);
});

test('native size and aspect override legacy directives, references survive, estimates use the region',()=>{
  const body=imageRequest({input:[{type:'text',text:'@size=2K @aspect=16:9 fox'},{type:'image',data:'AA==',mimeType:'image/png'}]}, {size:'4K',aspectRatio:'4:3'});
  assert.deepEqual(body.generationConfig.imageConfig,{imageSize:'4K',aspectRatio:'4:3'});
  assert.equal(body.contents[0].parts[0].text,'fox');
  assert.equal(body.contents[0].parts[1].inlineData.data,'AA==');
  const result={model:'gemini-3.1-flash-image',output:[]};readImages(eu,mockImage,result);
  assert.equal(result.output.length,1);
  assert.equal(result.usage.cost.output,0.0066);
  assert.throws(()=>readImages(eu,{}, {output:[]}),/no image/);
});

test('Decision questions, multimodal inputs, zero probability, scores, usage and incomplete replies',()=>{
  const state={color:'red'};
  const questions={yes:{type:'bool',instructions:'Blue?',criteria:{true:'Blue',false:'Other'}},
    pick:{type:'choice',instructions:'Pick',criteria:{red:'R',blue:'B'}},
    score:{type:'score',instructions:'Rate',criteria:['low','high']}};
  const context={state,questions,images:[{type:'image',data:'AA==',mimeType:'image/png'}]};
  const req=decisionRequest({id:'gemini-decision-73'},context);
  assert.equal(req.model,'gemini-decision-73'); assert.equal(req.input[1].mime_type,'image/png');
  assert.deepEqual(req.questions.yes.criteria,{true_description:'Blue',false_description:'Other'});
  const result={model:'gemini-decision-2',answers:{}};
  const data={usage:{total_input_tokens:1000},answers:{yes:{type:'noul',noul:0},pick:{type:'choice',choice:'red',confidence:1,probabilities:{red:1,blue:0}},score:{type:'score',score:0.6,confidence:0.82}}};
  readDecisions(eu,context,data,result);assert.equal(result.answers.yes.probability,0);assert.equal(result.answers.score.score,0.6);
  assert.ok(Math.abs(result.usage.cost.total-0.00011)<1e-10);
  delete data.answers.score;assert.throws(()=>readDecisions(eu,context,data,{}),/invalid/);
});

test('TUI discovery shows a cancellable loader and warns only for Decision opt-in without Codemode', async t => {
  initTheme('dark', false);
  const dir = mkdtempSync(join(tmpdir(), 'pi-picker-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'settings.json');
  const menu = capabilities({getActiveTools: () => [], registerProvider() {}, unregisterProvider() {}}, 'vertex', path);
  menu.sync(eu);
  const notices = [], loaders = [];
  let cancel = true;
  t.mock.method(globalThis, 'fetch', async () => new Response(matrix));
  const ctx = {mode:'tui', ui:{
    notify: (msg, level) => notices.push({msg, level}),
    select: async (_, choices) => choices[0],
    custom: build => new Promise(resolve => {
      const loader = build({requestRender() {}}, {fg: (_, s) => s}, {}, value => {
        loader.dispose();
        resolve(value);
      });
      loaders.push(loader);
      if (cancel) loader.handleInput('\x1b');
    }),
  }};
  await menu.rows(ctx)[0].edit();
  assert.equal(loaders[0].signal.aborted, true);
  assert.equal(menu.rows(ctx)[0].value, 'Off');
  assert.deepEqual(notices, []);
  cancel = false;
  await menu.rows(ctx)[1].edit();
  assert.equal(menu.rows(ctx)[1].value, 'gemini-decision-73');
  await menu.rows(ctx)[1].edit();
  assert.equal(menu.rows(ctx)[1].value, 'Off');
  assert.equal(loaders.length, 2);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, 'warning');
  assert.match(notices[0].msg, /pi --tools \+codemode/);
});

test('real Pi registry: persistent opt-in, Codemode status, pinning, disable offline, reject stale calls',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-registry-'));
  const path=join(dir,'settings.json');
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:null,modelsStorePath:join(dir,'models.json'),refreshOnCreate:false});
  t.after(()=>{runtime.dispose();rmSync(dir,{force:true,recursive:true})});
  const registry=new ModelRegistry(runtime);
  const tools=new Map();let active=[];
  const pi={registerProvider:(...args)=>registry.registerProvider(...args),unregisterProvider:id=>registry.unregisterProvider(id),
    registerTool:tool=>tools.set(tool.name,tool),getActiveTools:()=>active};
  const menu=capabilities(pi,'vertex',path);menu.sync(eu);
  const called=[];let offline=false;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if(offline) throw new Error('offline');
    const u=new URL(url);called.push(u);
    if(u.hostname==='docs.cloud.google.com')return new Response(matrix);
    assert.equal(u.hostname,'aiplatform.eu.rep.googleapis.com');
    if(!options.body)return Response.json({publisherModels:[{name:selected}]});
    assert.match(u.pathname,/\/locations\/eu\//);
    return Response.json(mockImage);
  });
  const ctx={modelRegistry:registry,ui:{select:async(_,items)=>items[0],notify:msg=>assert.fail(msg)}};
  const images=()=>registry.getModelsOfType('image','google-vertex-images');
  assert.equal(images().length,0);assert.equal(tools.size,0);
  assert.equal(menu.rows(ctx).length,2);
  assert.equal(menu.codemodeStatus(),'Codemode: Off');active=['codemode'];assert.equal(menu.codemodeStatus(),'Codemode: Active');
  await menu.rows(ctx)[0].edit();await menu.rows(ctx)[1].edit();
  assert.equal(images()[0].id,selected);
  assert.equal(registry.getModelsOfType('classifier','google-vertex-decisions')[0].id,'gemini-decision-73');
  assert.equal(tools.get('vertex_generate_image').exposure,'deferred');
  const before=tools.get('vertex_generate_image');
  const res=await before.execute('id',{prompt:'one dot'},undefined,undefined,ctx);
  assert.equal(readFileSync(res.details.paths[0],'utf8'),'hello');rmSync(res.details.paths[0]);
  menu.sync({...eu,location:'global'}); assert.equal(images().length,0);
  assert.equal(tools.get('vertex_generate_image').exposure,'hidden');
  await assert.rejects(before.execute('id',{prompt:'dot'},undefined,undefined,ctx),/disabled/);
  menu.sync({...eu,project:'other-project'});assert.equal(images().length,0);
  menu.sync(eu);assert.equal(images()[0].id,selected);
  offline=true; await menu.rows(ctx)[0].edit();assert.equal(images().length,0);
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8'))['demo-project/eu'],{classifier:'gemini-decision-73'});
  assert.equal(called.length,4);
  writeFileSync(path,'{}');const m=registry.getModelsOfType('classifier','google-vertex-decisions')[0];
  const result=await registry.classify(m,{state:{},questions:{q:{type:'score',instructions:'?',criteria:['no','yes']}}});
  assert.match(result.errorMessage,/disabled/);
});
