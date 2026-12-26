import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const readme = readFileSync("README.md", "utf8");
const preview = "assets/gcp-setup.png";

test("the reviewed Pi preview and README match the registered /gcp-setup menu", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.CLOUDSDK_CONFIG = dir;
  writeFileSync(join(dir, "application_default_credentials.json"), JSON.stringify({
    type: "authorized_user", client_id: "test", client_secret: "test", refresh_token: "test",
  }));
  for (const name of Object.keys(process.env)) {
    if (/^(GOOGLE_|VERTEX_|ANTHROPIC_VERTEX_|GCLOUD_|CLOUD_ML_|PI_CACHE_)/.test(name)) delete process.env[name];
  }
  writeFileSync(join(dir, "gcp-agent-platform.json"), JSON.stringify({ project: "demo-project", location: "global", authMode: "adc" }));
  writeFileSync(join(dir, "google-vertex-capabilities.json"), JSON.stringify({
    "demo-project/global": { image: "gemini-3.1-flash-lite-image", classifier: "gemini-decision-2" },
  }));
  const { default: extension } = await import("../extensions/gcp-agent-platform/index.ts");
  const commands = new Map();
  extension({
    registerCommand: (name, command) => commands.set(name, command),
    getActiveTools: () => ["codemode"], events: { on() {} }, on() {}, registerTool() {}, registerProvider() {},
  });
  let menu;
  await commands.get("gcp-setup").handler("", {
    hasUI: true, mode: "rpc",
    ui: { select(title, rows) { menu = `${title}\n\n→ ${rows.join("\n  ")}`; }, setStatus() {} },
  });
  assert.ok(menu, "setup did not open");
  const example = readme.match(/### Run `\/gcp-setup`[\s\S]*?```text\n([\s\S]*?)\n```/);
  assert.equal(example?.[1], menu, "README setup example differs from the live menu");
  // Bind the manually reviewed pixels to this exact menu, not just the filename.
  const review = createHash("sha256").update(menu).update(readFileSync(preview)).digest("hex");
  assert.equal(review, "7de739f8bfa53ade6875faec9261a5f17168d99091832edb15657e26245396ca", "Review the screenshot against the menu before updating the digest");
});

test("npm includes the documented screenshots, Pi preview and current patch notes", () => {
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" }));
  const files = new Set(pack.files.map(f => f.path));
  const images = [...readme.matchAll(/!\[[^\]]*\]\(\.\/(assets\/[^)]+)\)/g)].map(m => m[1]);
  assert.equal(images[0], preview);
  for (const screen of ["authentication-setup", "claude-cache", "gemini-cache", "tracking-id"]) {
    assert.ok(images.includes(`assets/${screen}.png`), `Missing gallery screenshot: ${screen}`);
  }
  assert.equal(pkg.pi.image, `https://raw.githubusercontent.com/nilskluewer/pi-gcp-agent-platform/main/${preview}`);
  assert.equal(pkg.pi.changelogPath, "PATCH_NOTES.md");
  for (const file of ["README.md", pkg.pi.changelogPath, ...images]) assert.ok(files.has(file), `Not packed: ${file}`);
  for (const file of files) if (/^assets\/.*\.png$/.test(file)) assert.ok(images.includes(file), `Missing from README: ${file}`);
  const notes = readFileSync(pkg.pi.changelogPath, "utf8").split(/^## /m)[1];
  assert.equal(notes?.split("\n")[0], pack.version, "Latest patch notes must match the package version");
  assert.match(notes, /^- \S/m, "Missing release summary");
});
