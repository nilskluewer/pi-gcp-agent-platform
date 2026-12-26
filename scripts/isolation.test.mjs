import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { UserRefreshClient } from 'google-auth-library';
import { capabilities } from '../extensions/gcp-agent-platform/capabilities.ts';
import { vertexAccess, searchConnection } from '../extensions/gcp-agent-platform/images.ts';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-isolation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Pi rejects stale handles even when both targets enabled identical models', async t => {
  const dir = temp(t);
  const path = join(dir, 'settings.json');
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null,
    modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  t.after(() => runtime.dispose());
  const registry = new ModelRegistry(runtime);
  const menu = capabilities({
    registerProvider: (...args) => registry.registerProvider(...args),
    unregisterProvider: id => registry.unregisterProvider(id), registerTool() {},
  }, 'vertex', path);
  const models = { classifier: 'gemini-decision-2', image: 'gemini-3.1-flash-image' };
  writeFileSync(path, JSON.stringify({'demo/eu': models, 'demo/global': models, 'other/eu': models}));
  const eu = { kind: 'vertex', project: 'demo', location: 'eu', headers: async () => ({}) };
  const posted = [];
  const network = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (new URL(url).hostname === 'docs.cloud.google.com') {
      return new Response(`<table><tr><th>Model</th><th>EU (eu)</th><th>Global (global)</th></tr>
        ${Object.values(models).map(id => `<tr><td>(${id})</td><td aria-label="Supported"></td><td aria-label="Supported"></td></tr>`).join('')}</table>`);
    }
    if (!opts.body) return Response.json({ publisherModels: [{ name: models.image }] });
    posted.push(url);
    return Response.json({ answers: { q: { type: 'noul', noul: 1 } },
      candidates: [{content: {parts: [{inlineData: {data: 'AA==', mimeType:'image/png'}}]}}] });
  });
  const handles = () => ({
    classifier: registry.getModelsOfType('classifier','google-vertex-decisions')[0],
    image: registry.getModelsOfType('image','google-vertex-images')[0],
  });
  const run = async m => [
    await registry.classify(m.classifier, {state:{}, questions:{q:{type:'bool', instructions:'?', criteria:{true:'Yes',false:'No'}}}}),
    await registry.generateImages(m.image, {input:[{type:'text',text:'dot'}]}),
  ];
  menu.sync(eu);
  const old = handles();
  for (const target of [{...eu, location: 'global'}, {...eu, project: 'other'}]) {
    menu.sync(target);
    const before = network.mock.callCount();
    for (const result of await run(old)) assert.match(result.errorMessage, /settings changed/);
    assert.equal(network.mock.callCount(), before);
    for (const result of await run(handles())) assert.equal(result.stopReason, 'stop', result.errorMessage);
    for (const url of posted.splice(0)) assert.ok(url.includes(`/projects/${target.project}/locations/${target.location}/`));
  }
});

test('same-path ADC rotation updates native providers and managed search', async t => {
  const file = join(temp(t), 'adc.json');
  const resolve = () => JSON.parse(readFileSync(file, 'utf8'));
  const access = vertexAccess('demo', 'eu', resolve);
  const managed = searchConnection('demo', 'eu', 'adc', resolve, () => true);
  t.mock.method(UserRefreshClient.prototype, 'getAccessToken', async function () {
    return { token: this.credentials.refresh_token };
  });
  t.mock.method(globalThis, 'fetch', async (_, opts) => new Response(opts.headers.get('authorization')));
  for (const token of ['first', 'second']) {
    writeFileSync(file, JSON.stringify({type:'authorized_user',client_id:'test',client_secret:'test',refresh_token:token}));
    assert.equal((await access.headers()).Authorization, 'Bearer ' + token);
    const response = await managed.request('https://aiplatform.eu.rep.googleapis.com/v1beta1/publishers/google/models', {});
    assert.equal(await response.text(), 'Bearer ' + token);
  }
  writeFileSync(file, '{}');
  await assert.rejects(access.headers(), /authentication failed/);
});
