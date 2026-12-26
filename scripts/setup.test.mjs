// Setup and cache commands: the active setup is visible, editable per field, and safe to cancel.
// Exercises the registered commands with scripted UI responses. No GCP calls.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "vertex-setup-test-"));
try {
  process.env.PI_CODING_AGENT_DIR = tmp;
  for (const name of ["GOOGLE_CLOUD_PROJECT", "ANTHROPIC_VERTEX_PROJECT_ID", "GCLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS", "VERTEX_IMPERSONATE_SERVICE_ACCOUNT", "GOOGLE_CLOUD_LOCATION", "CLOUD_ML_REGION", "VERTEX_REGION", "PI_CACHE_RETENTION"]) {
    delete process.env[name];
  }
  const configPath = join(tmp, "gcp-agent-platform.json");
  const keyPath = join(tmp, "key.json");
  writeFileSync(keyPath, JSON.stringify({ type: "service_account", client_email: "test@example.iam.gserviceaccount.com", private_key: "test-only-not-a-real-key" }));
  const {
    default: extension,
    buildAnthropicLabelHeaders,
    buildObservabilityHeaders,
    encodeVertexBillingLabelsHeader,
    normalizeBillingLabels,
    normalizeObservabilityLabels,
    parseSetupArgs,
    withTrackingId,
  } = await import("../extensions/gcp-agent-platform/index.ts");
  const { createVertexClientOpts } = await import("../extensions/gcp-agent-platform/anthropic.ts");
  const commands = new Map();
  const events = new Map();
  const providers = [];
  extension({
    events: { on: (name, handler) => events.set(name, handler) },
    registerCommand: (name, command) => commands.set(name, command),
    registerProvider: name => providers.push(name),
    getActiveTools: () => ["read"],
    on: (name, handler) => events.set(name, handler),
  });
  await events.get("session_start")({}, { ui: { setStatus: () => assert.fail("unexpected GCP status") } });
  const connection = () => {
    let result;
    events.get("nilskluewer:gcp-search:v1")(value => { result = value; });
    return result;
  };
  assert.equal(connection(), null);
  assert.deepEqual(providers, []);
  assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(process.env.VERTEX_REGION, undefined);
  const readConfig = () => JSON.parse(readFileSync(configPath, "utf8"));
  const AUTH = "Google Cloud authentication method";
  const PROJECT = "Google Cloud project ID";
  const LOCATION = "Google Cloud location (eu, global, us, ...)";
  const MENU = "Google Cloud setup · Codemode: Off";

  // Answers dialogs from a script of [title prefix, answer] steps. Select answers match an
  // option by prefix; undefined means Escape. Fails on any unexpected dialog.
  const run = async (command, steps, args = "") => {
    const notices = [];
    const dialogs = [];
    const next = (title, details) => {
      dialogs.push({ title, ...details });
      const step = steps.shift();
      assert.ok(step, `unexpected dialog: ${title}`);
      assert.ok(title.startsWith(step[0]), `expected dialog "${step[0]}", got "${title}"`);
      return step[1];
    };
    await commands.get(command).handler(args, {
      hasUI: true,
      mode: "rpc",
      ui: {
        input: async (title, placeholder) => next(title, { placeholder }),
        select: async (title, options) => {
          const answer = next(title, { options });
          if (answer === undefined) return undefined;
          const option = options.find((candidate) => candidate.startsWith(answer));
          assert.ok(option, `no option "${answer}" in ${JSON.stringify(options)}`);
          return option;
        },
        notify: (message) => notices.push(message),
        setStatus() {},
        confirm: async () => false,
      },
    });
    assert.deepEqual(steps, [], "all scripted dialogs must be shown");
    return { notices, dialogs };
  };

  assert.deepEqual(
    [...commands.keys()],
    ["gcp-setup", "setup-gemini-vertexai", "setup-vertexai", "gcp-cache", "vertex-cache"],
  );

  // Fresh installs open the menu directly and do not require credentials.
  for (const steps of [[[MENU, undefined]], [[MENU, "Project"], [PROJECT, undefined], [MENU, "Done"]]]) {
    const { notices } = await run("gcp-setup", steps);
    assert.ok(!existsSync(configPath));
    assert.deepEqual(notices, []);
  }
  await run("gcp-setup", [
    [MENU, "Authentication"], [AUTH, "service-account"],
    ["Service Account JSON key file path", keyPath],
    [MENU, "Project"], [PROJECT, "  first-project  "],
    [MENU, "Location"], [LOCATION, ""], [MENU, "Done"],
  ]);
  let saved = readConfig();
  assert.equal(saved.project, "first-project");
  const managed = connection();
  assert.equal(managed.project, "first-project");
  assert.equal(managed.location, "eu");
  assert.equal(managed.authMode, "service-account");
  assert.equal(process.env.VERTEX_REGION, undefined);
  await assert.rejects(managed.request("https://aiplatform.googleapis.com/v1beta1/publishers/google/models", {}), /endpoint/);
  assert.ok(providers.includes("anthropic-vertex"));
  assert.equal(saved.location, "eu");
  assert.equal(saved.authMode, "service-account");

  // An existing setup opens as a menu with every active value; leaving it changes nothing.
  const beforeView = readFileSync(configPath, "utf8");
  for (const leave of ["Done", undefined]) {
    const { dialogs, notices } = await run("gcp-setup", [[MENU, leave]]);
    assert.deepEqual(dialogs[0].options, [
      "Project         first-project",
      "Location        eu",
      `Authentication  Service Account key (${keyPath})`,
      "Image generation Off",
      "Decision models Off",
      "Web search      Off",
      "Claude cache    5m",
      "Gemini cache    300s",
      "Tracking ID     not set",
      "Done",
    ]);
    assert.deepEqual(notices, []);
    assert.equal(readFileSync(configPath, "utf8"), beforeView);
  }

  // Editors start from the active value; empty input and Escape keep it.
  for (const [row, title, value] of [["Project", PROJECT, "first-project"], ["Location", LOCATION, "eu"]]) {
    for (const answer of ["", undefined]) {
      const { dialogs } = await run("gcp-setup", [[MENU, row], [title, answer], [MENU, "Done"]]);
      assert.equal(dialogs[1].placeholder, value);
      assert.equal(readFileSync(configPath, "utf8"), beforeView);
    }
  }
  await run("gcp-setup", [[MENU, "Project"], [PROJECT, " replacement-project "], [MENU, "Done"]]);
  saved = readConfig();
  assert.deepEqual(saved, { ...JSON.parse(beforeView), project: "replacement-project" });
  await assert.rejects(managed.request("https://aiplatform.eu.rep.googleapis.com/v1beta1/publishers/google/models", {}), /settings changed/);

  // The current choice is listed first, so Enter keeps it.
  const { dialogs: authDialogs } = await run("gcp-setup", [
    [MENU, "Authentication"],
    [AUTH, "impersonation"],
    ["Target Service Account email", "target@example.iam.gserviceaccount.com"],
    ["Source Service Account JSON key file", keyPath],
    [MENU, "Done"],
  ]);
  assert.equal(authDialogs[1].options[0], "service-account (Service Account JSON key file) — current");
  assert.equal(authDialogs[3].placeholder, undefined, "a service-account key must not be offered as impersonation source");
  saved = readConfig();
  assert.equal(saved.authMode, "impersonation");
  assert.equal(saved.impersonateServiceAccount, "target@example.iam.gserviceaccount.com");

  // Flags change only what they name; the impersonation source identity must survive.
  await run("gcp-setup", [], "--tracking-id ctd-7f93b12a");
  assert.deepEqual(readConfig(), {
    ...saved,
    billingLabels: { app: "pi", component: "ctd-7f93b12a" },
    observabilityLabels: { "ctd-user": "ctd-7f93b12a" },
  });
  const beforeInvalid = readFileSync(configPath, "utf8");
  const invalid = await run("gcp-setup", [], "--tracking-id Not.Valid");
  assert.match(invalid.notices[0], /^Tracking ID must be/);
  assert.equal(readFileSync(configPath, "utf8"), beforeInvalid);

  // Tracking ID through the menu: replace, reject, remove.
  const { dialogs: trackingDialogs } = await run("gcp-setup", [
    [MENU, "Tracking ID     ctd-7f93b12a"],
    ["Tracking ID", "ctd-000000000001"],
    [MENU, "Tracking ID     ctd-000000000001"],
    ["Tracking ID", "Not Valid"],
    [MENU, "Done"],
  ]);
  assert.equal(trackingDialogs[1].placeholder, "ctd-7f93b12a");
  assert.equal(readConfig().billingLabels.component, "ctd-000000000001");
  await run("gcp-setup", [[MENU, "Tracking ID"], ["Tracking ID", ""], [MENU, "Done"]]);
  assert.equal(readConfig().observabilityLabels, undefined);
  assert.deepEqual(readConfig().billingLabels, { app: "pi" });
  assert.deepEqual(
    withTrackingId({ billingLabels: { component: "team" }, observabilityLabels: { env: "dev" } }, undefined),
    { billingLabels: { component: "team" }, observabilityLabels: { env: "dev" } },
  );

  // Cache TTLs through both commands, including a value that is not a preset.
  await run("gcp-cache", [["Google Cloud cache TTLs", "Gemini — 300s"], ["Gemini cache", "custom"], ["Gemini cache TTL in seconds", "900"]]);
  const { dialogs: ttlDialogs } = await run("gcp-setup", [[MENU, "Gemini cache    900s"], ["Gemini cache", "900s"], [MENU, "Done"]]);
  assert.equal(ttlDialogs[1].options[0], "900s — current");
  await run("gcp-cache", [], "anthropic 1h");
  assert.equal(readConfig().geminiCacheTtlSeconds, 900);
  assert.equal(readConfig().anthropicCacheTtl, "1h");
  const { notices: badTtl } = await run("gcp-cache", [], "gemini 5m");
  assert.match(badTtl[0], /^Usage: \/gcp-cache gemini/);
  assert.equal(readConfig().geminiCacheTtlSeconds, 900);

  // Vertex billing & observability label normalization, header encoding, and CLI flags
  assert.deepEqual(
    normalizeBillingLabels({ App: "Pi", component: "ctd-7f93b12a", "1bad": "x", bad: "has space" }),
    { app: "pi", component: "ctd-7f93b12a" },
  );
  assert.deepEqual(
    normalizeObservabilityLabels({ "CTD-User": "ctd-7f93b12a", bad: "line1\nline2", empty: "" }),
    { "ctd-user": "ctd-7f93b12a" },
  );
  const encoded = encodeVertexBillingLabelsHeader({ app: "pi", component: "ctd-7f93b12a" });
  assert.equal(
    Buffer.from(encoded, "base64").toString("utf8"),
    JSON.stringify({ app: "pi", component: "ctd-7f93b12a" }),
  );
  const anthHeaders = buildAnthropicLabelHeaders(
    { app: "pi", component: "ctd-7f93b12a" },
    { "ctd-user": "ctd-7f93b12a" },
  );
  assert.deepEqual(anthHeaders, {
    "x-goog-agent-platform-observability-label-ctd-user": "ctd-7f93b12a",
    "X-Vertex-AI-Labels": encoded,
  });
  assert.deepEqual(buildObservabilityHeaders({ "ctd-user": "ctd-7f93b12a" }), {
    "x-goog-agent-platform-observability-label-ctd-user": "ctd-7f93b12a",
  });
  const clientOpts = createVertexClientOpts("p", "eu", true, anthHeaders);
  assert.deepEqual(clientOpts.defaultHeaders, anthHeaders);

  const cliParsed = parseSetupArgs(
    "proj eu --billing-label app=pi --billing-label component=ctd-7f93b12a --observability-label ctd-user=ctd-7f93b12a",
  );
  assert.deepEqual(cliParsed.billingLabels, { app: "pi", component: "ctd-7f93b12a" });
  assert.deepEqual(cliParsed.observabilityLabels, { "ctd-user": "ctd-7f93b12a" });
  const cleared = parseSetupArgs("proj eu --clear-labels");
  assert.deepEqual(cleared.billingLabels, {});
  assert.deepEqual(cleared.observabilityLabels, {});

  await commands.get("gcp-setup").handler(
    "replacement-project eu --billing-label app=pi --billing-label component=ctd-7f93b12a --observability-label ctd-user=ctd-7f93b12a",
    { hasUI: false, ui: { notify() {}, setStatus() {} } },
  );
  saved = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(saved.billingLabels, { app: "pi", component: "ctd-7f93b12a" });
  assert.deepEqual(saved.observabilityLabels, { "ctd-user": "ctd-7f93b12a" });

  await commands.get("gcp-setup").handler(
    "replacement-project eu --clear-labels",
    { hasUI: false, ui: { notify() {}, setStatus() {} } },
  );
  saved = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(saved.billingLabels, undefined);
  assert.equal(saved.observabilityLabels, undefined);

  console.log("setup ok: first setup, menu, prefilled values, authentication, tracking ID, cache TTLs, labels, and cancellation");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
