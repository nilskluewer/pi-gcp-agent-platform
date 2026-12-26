import assert from 'node:assert/strict';
import { matrixURL, regionalModels } from '../extensions/gcp-agent-platform/catalog.ts';

const response = await fetch(matrixURL, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
assert.ok(response.ok, `Location matrix returned HTTP ${response.status}`);
const html = await response.text();
for (const location of ['global', 'eu', 'us']) {
  for (const kind of ['image', 'classifier']) {
    const models = regionalModels(html, location, kind);
    console.log(location, kind, models.map(model => model.id));
    if (location === 'global') assert.ok(models.length, `No global ${kind} models found. Check Google's table format.`);
  }
}
