/**
 * pi-gcp-agent-platform — Claude and Gemini on Google Cloud Vertex AI / Gemini
 * Enterprise Agent Platform.
 *
 * Pi already ships the low-level google-vertex provider implementation. This
 * extension owns the shared Google Cloud project, region, strict auth mode
 * (ADC, service account JSON key, or service account impersonation), and prompt
 * cache TTL configuration, then registers the AnthropicVertex adapter for Claude
 * alongside Pi's native Gemini provider.
 *
 * Strict authentication contract (never falls back to another identity):
 *   - "adc": uses only the user ADC file (~/.config/gcloud/application_default_credentials.json
 *     or $CLOUDSDK_CONFIG/application_default_credentials.json) with type="authorized_user".
 *   - "service-account": uses only the configured serviceAccountKeyPath with type="service_account".
 *   - "impersonation": uses only the generated ~/.pi/agent/gcp-agent-platform-impersonated-adc.json
 *     with type="impersonated_service_account" for target impersonateServiceAccount.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  getApiProvider,
  getModels,
  type Api,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai/compat";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
  registerAnthropicVertexProvider,
  type AnthropicCacheTtl,
} from "./anthropic.ts";
import { vertexAccess, searchConnection } from "./images.ts";
import { capabilities } from "./capabilities.ts";
import { nativeSearch } from "./search/index.ts";
import { promptChoice, promptText, type Choice } from "./prompts.ts";

export type { AnthropicCacheTtl } from "./anthropic.ts";
export type AuthMode = "adc" | "service-account" | "impersonation";

export type VertexSetupConfig = {
  project?: string;
  location?: string;
  authMode?: AuthMode;
  serviceAccountKeyPath?: string;
  impersonateServiceAccount?: string;
  anthropicCacheTtl?: AnthropicCacheTtl;
  geminiCacheTtlSeconds?: number;
  billingLabels?: Record<string, string>;
  observabilityLabels?: Record<string, string>;
};

export type ResolvedVertexConfig = {
  project?: string;
  location: string;
  authMode: AuthMode;
  serviceAccountKeyPath?: string;
  impersonateServiceAccount?: string;
  anthropicCacheTtl: AnthropicCacheTtl;
  geminiCacheTtlSeconds: number;
  billingLabels: Record<string, string>;
  observabilityLabels: Record<string, string>;
};

export const GEMINI_CACHE_MODELS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-4-argon",
]);

const CONFIG_FILE = join(getAgentDir(), "gcp-agent-platform.json");
const LEGACY_ANTHROPIC_CONFIG_FILE = join(
  getAgentDir(),
  "anthropic-vertex-enterprise-agent-platform.json",
);
const IMPERSONATED_ADC_FILE = join(
  getAgentDir(),
  "gcp-agent-platform-impersonated-adc.json",
);
const DEFAULT_ADC_FILE = join(
  homedir(),
  ".config",
  "gcloud",
  "application_default_credentials.json",
);
const DEFAULT_REGION = "eu";
const DEFAULT_GEMINI_CACHE_TTL_SECONDS = 300;
const EXTENSION_ID = "gcp-agent-platform";
const SA_EMAIL_PATTERN =
  /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/i;
const OBSERVABILITY_HEADER_PREFIX =
  "x-goog-agent-platform-observability-label-";
const BILLING_LABEL_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;
const BILLING_LABEL_VALUE_PATTERN = /^[a-z0-9_-]{0,63}$/;
const OBSERVABILITY_LABEL_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const TRACKING_LABEL_KEY = "ctd-user";
// The ID is also a billing label value, which only allows lowercase characters.
const TRACKING_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const INVALID_TRACKING_ID_MESSAGE =
  "Tracking ID must be 1-63 lowercase letters, digits, hyphens, or underscores, starting with a letter or digit (example: ctd-7f93b12a0001).";
const MAX_VERTEX_LABELS = 32;
const MAX_OBSERVABILITY_VALUE_BYTES = 1024;

const INITIAL_ENV = {
  GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
  ANTHROPIC_VERTEX_PROJECT_ID: process.env.ANTHROPIC_VERTEX_PROJECT_ID,
  GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
  GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION,
  CLOUD_ML_REGION: process.env.CLOUD_ML_REGION,
  VERTEX_REGION: process.env.VERTEX_REGION,
  GOOGLE_APPLICATION_CREDENTIALS:
    process.env.GOOGLE_APPLICATION_CREDENTIALS &&
    process.env.GOOGLE_APPLICATION_CREDENTIALS !== IMPERSONATED_ADC_FILE
      ? process.env.GOOGLE_APPLICATION_CREDENTIALS
      : undefined,
  VERTEX_IMPERSONATE_SERVICE_ACCOUNT:
    process.env.VERTEX_IMPERSONATE_SERVICE_ACCOUNT,
  PI_CACHE_RETENTION: process.env.PI_CACHE_RETENTION,
};

let currentConfig: ResolvedVertexConfig = resolveConfig(
  readSetupConfig(),
  INITIAL_ENV,
);
applyEnvironment(currentConfig);
let extraModels: ReturnType<typeof capabilities>;
let webSearch: ReturnType<typeof nativeSearch>;

export default function (pi: ExtensionAPI) {
  extraModels = capabilities(pi, "vertex", join(getAgentDir(), "google-vertex-capabilities.json"));
  webSearch = nativeSearch(pi, join(getAgentDir(), "google-vertex-search.json"));
  registerSetupCommand(pi);
  registerCacheCommand(pi);
  registerAllVertexProviders(pi, currentConfig);

  // Resolve on demand so either extension can load first. No tokens on the event bus.
  let connection: ReturnType<typeof searchConnection> | undefined;
  let previous: ResolvedVertexConfig | undefined;
  pi.events.on("nilskluewer:gcp-search:v1", reply => {
    if (typeof reply !== "function") return;
    const config = currentConfig;
    if (!config.project) return reply(null);
    if (previous !== config) {
      connection = searchConnection(config.project, config.location, config.authMode,
        () => resolveStrictCredentials(config).credentials, () => config === currentConfig);
      previous = config;
    }
    reply(connection);
  });

  pi.on("session_start", async (_event, ctx) => {
    webSearch.onModel(ctx.model);
    updateStatus(ctx, currentConfig);
  });
  pi.on("model_select", async (event, ctx) => {
    webSearch.onModel(event.model);
    updateStatus(ctx, currentConfig, event.model.provider);
  });
}

export function expandPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

export function isValidServiceAccountEmail(email: string): boolean {
  return SA_EMAIL_PATTERN.test(email.trim());
}

export function normalizeBillingLabels(
  raw: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (Object.keys(result).length >= MAX_VERTEX_LABELS) break;
    const key = rawKey.trim().toLowerCase();
    const value = typeof rawValue === "string" ? rawValue.trim().toLowerCase() : "";
    if (
      !BILLING_LABEL_KEY_PATTERN.test(key) ||
      !BILLING_LABEL_VALUE_PATTERN.test(value)
    ) {
      console.warn(
        `[pi-gcp-agent-platform] ignoring invalid Google Cloud billing label "${rawKey}"`,
      );
      continue;
    }
    result[key] = value;
  }
  return result;
}

export function normalizeObservabilityLabels(
  raw: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (Object.keys(result).length >= MAX_VERTEX_LABELS) break;
    const key = rawKey.trim().toLowerCase();
    const value = typeof rawValue === "string" ? rawValue.trim() : "";
    if (
      !OBSERVABILITY_LABEL_KEY_PATTERN.test(key) ||
      !value ||
      /[\r\n]/.test(value) ||
      Buffer.byteLength(value, "utf8") > MAX_OBSERVABILITY_VALUE_BYTES
    ) {
      console.warn(
        `[pi-gcp-agent-platform] ignoring invalid Google Cloud observability label "${rawKey}"`,
      );
      continue;
    }
    result[key] = value;
  }
  return result;
}

type VertexLabels = Pick<
  ResolvedVertexConfig,
  "billingLabels" | "observabilityLabels"
>;

export function isValidTrackingId(id: string): boolean {
  return TRACKING_ID_PATTERN.test(id);
}

export function getTrackingId(labels: VertexLabels): string | undefined {
  return labels.observabilityLabels[TRACKING_LABEL_KEY];
}

/**
 * Sets the tracking ID in the inference-log label and in the `component` billing
 * label, or removes it from both. Unrelated labels stay unchanged.
 */
export function withTrackingId(
  labels: VertexLabels,
  id: string | undefined,
): VertexLabels {
  const billingLabels = { ...labels.billingLabels };
  const observabilityLabels = { ...labels.observabilityLabels };
  if (id) {
    observabilityLabels[TRACKING_LABEL_KEY] = id;
    billingLabels.app ??= "pi";
    billingLabels.component = id;
  } else {
    if (billingLabels.component === getTrackingId(labels)) {
      delete billingLabels.component;
    }
    delete observabilityLabels[TRACKING_LABEL_KEY];
  }
  return { billingLabels, observabilityLabels };
}

export function buildObservabilityHeaders(
  observabilityLabels: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(observabilityLabels)) {
    headers[`${OBSERVABILITY_HEADER_PREFIX}${key}`] = value;
  }
  return headers;
}

export function encodeVertexBillingLabelsHeader(
  billingLabels: Record<string, string>,
): string | undefined {
  if (Object.keys(billingLabels).length === 0) return undefined;
  return Buffer.from(JSON.stringify(billingLabels), "utf8").toString("base64");
}

export function buildAnthropicLabelHeaders(
  billingLabels: Record<string, string>,
  observabilityLabels: Record<string, string>,
): Record<string, string> {
  const headers = buildObservabilityHeaders(observabilityLabels);
  const encodedBilling = encodeVertexBillingLabelsHeader(billingLabels);
  if (encodedBilling) {
    headers["X-Vertex-AI-Labels"] = encodedBilling;
  }
  return headers;
}

function writeSecureFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod errors on filesystems that do not support POSIX modes.
  }
}

function updateStatus(
  ctx: { model?: { provider: string }; ui: { setStatus(key: string, text: string | undefined): void } },
  config: ResolvedVertexConfig,
  provider = ctx.model?.provider,
): void {
  if (!config.project) return;
  if (provider !== "google-vertex" && provider !== "anthropic-vertex") {
    ctx.ui.setStatus(EXTENSION_ID, undefined);
    return;
  }
  const authBadge =
    config.authMode === "impersonation"
      ? "impersonated"
      : config.authMode === "service-account"
        ? "sa-key"
        : "adc";
  const geminiCacheLabel =
    config.geminiCacheTtlSeconds > 0
      ? `${config.geminiCacheTtlSeconds}s`
      : "off";
  ctx.ui.setStatus(
    EXTENSION_ID,
    `☁️ Google Cloud ${config.project}/${config.location} (${authBadge}, cache: ${provider === "google-vertex" ? geminiCacheLabel : config.anthropicCacheTtl})`,
  );
}

type EnvSnapshot = typeof INITIAL_ENV;

export function resolveConfig(
  saved: VertexSetupConfig,
  env?: Partial<EnvSnapshot>,
): ResolvedVertexConfig {
  const project =
    env?.GOOGLE_CLOUD_PROJECT ||
    env?.ANTHROPIC_VERTEX_PROJECT_ID ||
    env?.GCLOUD_PROJECT ||
    saved.project;

  const location =
    env?.GOOGLE_CLOUD_LOCATION ||
    env?.CLOUD_ML_REGION ||
    env?.VERTEX_REGION ||
    saved.location ||
    DEFAULT_REGION;

  // Saved explicit authMode wins when configured via /gcp-setup;
  // otherwise environment variables determine the mode. Note: VERTEX_IMPERSONATE_SERVICE_ACCOUNT
  // belongs to pi-web-search-research-llm-gcp unless authMode="impersonation" or
  // impersonateServiceAccount is explicitly configured in gcp-agent-platform.json.
  let authMode: AuthMode;
  if (
    saved.authMode === "adc" ||
    saved.authMode === "service-account" ||
    saved.authMode === "impersonation"
  ) {
    authMode = saved.authMode;
  } else if (saved.impersonateServiceAccount) {
    authMode = "impersonation";
  } else if (
    (env?.GOOGLE_APPLICATION_CREDENTIALS && env.GOOGLE_APPLICATION_CREDENTIALS !== resolveDefaultAdcPath()) ||
    saved.serviceAccountKeyPath
  ) {
    authMode = "service-account";
  } else {
    authMode = "adc";
  }

  const rawKeyPath =
    authMode === "adc"
      ? undefined
      : saved.serviceAccountKeyPath || env?.GOOGLE_APPLICATION_CREDENTIALS;

  const rawImpersonate =
    authMode === "impersonation"
      ? saved.impersonateServiceAccount ||
        env?.VERTEX_IMPERSONATE_SERVICE_ACCOUNT
      : undefined;

  let anthropicCacheTtl: AnthropicCacheTtl = "5m";
  if (
    saved.anthropicCacheTtl === "5m" ||
    saved.anthropicCacheTtl === "1h" ||
    saved.anthropicCacheTtl === "off"
  ) {
    anthropicCacheTtl = saved.anthropicCacheTtl;
  } else if (env?.PI_CACHE_RETENTION === "long") {
    anthropicCacheTtl = "1h";
  } else if (env?.PI_CACHE_RETENTION === "none") {
    anthropicCacheTtl = "off";
  }

  const geminiCacheTtlSeconds =
    typeof saved.geminiCacheTtlSeconds === "number" &&
    Number.isFinite(saved.geminiCacheTtlSeconds) &&
    saved.geminiCacheTtlSeconds >= 0
      ? Math.floor(saved.geminiCacheTtlSeconds)
      : DEFAULT_GEMINI_CACHE_TTL_SECONDS;

  return {
    project: project?.trim() || undefined,
    location: location.trim() || DEFAULT_REGION,
    authMode,
    serviceAccountKeyPath: rawKeyPath?.trim() || undefined,
    impersonateServiceAccount: rawImpersonate?.trim() || undefined,
    anthropicCacheTtl,
    geminiCacheTtlSeconds,
    billingLabels: normalizeBillingLabels(saved.billingLabels),
    observabilityLabels: normalizeObservabilityLabels(saved.observabilityLabels),
  };
}

function updateSavedConfig(patch: Partial<VertexSetupConfig>): ResolvedVertexConfig {
  // Start from the active config so values that came from the environment stay
  // in effect when only another setting changes.
  const nextSaved: VertexSetupConfig = { ...currentConfig, ...patch };
  if (nextSaved.authMode === "adc") {
    delete nextSaved.serviceAccountKeyPath;
    delete nextSaved.impersonateServiceAccount;
  } else if (nextSaved.authMode === "service-account") {
    delete nextSaved.impersonateServiceAccount;
  }
  writeSetupConfig(nextSaved);
  // Interactive setup / cache commands explicitly set the active runtime config.
  currentConfig = resolveConfig(nextSaved, undefined);
  applyEnvironment(currentConfig);
  return currentConfig;
}

export function resolveDefaultAdcPath(): string {
  const cloudsdkConfig = process.env.CLOUDSDK_CONFIG;
  if (cloudsdkConfig) {
    return join(cloudsdkConfig, "application_default_credentials.json");
  }
  return DEFAULT_ADC_FILE;
}

function resolveImpersonationSourcePath(
  serviceAccountKeyPath: string | undefined,
): string | undefined {
  if (serviceAccountKeyPath) {
    return expandPath(serviceAccountKeyPath);
  }
  if (INITIAL_ENV.GOOGLE_APPLICATION_CREDENTIALS) {
    return expandPath(INITIAL_ENV.GOOGLE_APPLICATION_CREDENTIALS);
  }
  return resolveDefaultAdcPath();
}

export function buildImpersonatedAdcPayload(
  targetServiceAccount: string,
  sourceCredentials: Record<string, unknown>,
): Record<string, unknown> {
  const trimmedTarget = targetServiceAccount.trim();
  if (!isValidServiceAccountEmail(trimmedTarget)) {
    throw new Error(
      `Invalid target service account email "${trimmedTarget}". Expected <name>@<project>.iam.gserviceaccount.com`,
    );
  }
  const unwrappedSource =
    sourceCredentials.type === "impersonated_service_account" &&
    typeof sourceCredentials.source_credentials === "object" &&
    sourceCredentials.source_credentials !== null
      ? (sourceCredentials.source_credentials as Record<string, unknown>)
      : sourceCredentials;

  if (
    unwrappedSource.type !== "service_account" &&
    unwrappedSource.type !== "authorized_user"
  ) {
    throw new Error(
      `Invalid impersonation source credentials (expected type="service_account" or "authorized_user", got "${String(unwrappedSource.type)}").`,
    );
  }

  return {
    type: "impersonated_service_account",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${trimmedTarget}:generateAccessToken`,
    source_credentials: unwrappedSource,
  };
}

function writeImpersonatedAdcFile(
  targetServiceAccount: string,
  sourcePath: string | undefined,
): string | undefined {
  const trimmedTarget = targetServiceAccount.trim();
  if (!isValidServiceAccountEmail(trimmedTarget)) {
    return undefined;
  }
  if (!sourcePath || !existsSync(sourcePath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(sourcePath, "utf8")) as Record<
      string,
      unknown
    >;
    const payload = buildImpersonatedAdcPayload(trimmedTarget, parsed);
    writeSecureFile(
      IMPERSONATED_ADC_FILE,
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    return IMPERSONATED_ADC_FILE;
  } catch (error) {
    console.warn(
      `[pi-gcp-agent-platform] failed to build impersonated ADC credentials from ${sourcePath}: ${String(error)}`,
    );
    return undefined;
  }
}

/**
 * Validates and returns the exact credential file path for `config.authMode`.
 * Throws an Error if the selected authentication mode is not properly configured
 * or its credential file has the wrong type, preventing any silent fallback to
 * another identity.
 */
export function resolveStrictCredentialsFile(
  config: ResolvedVertexConfig = currentConfig,
): string {
  return resolveStrictCredentials(config).path;
}

function resolveStrictCredentials(config: ResolvedVertexConfig) {
  if (config.authMode === "adc") {
    const adcPath = resolveDefaultAdcPath();
    if (!existsSync(adcPath)) {
      throw new Error(
        `ADC authentication mode is active, but ${adcPath} does not exist. Run: gcloud auth application-default login`,
      );
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(adcPath, "utf8")) as Record<
        string,
        unknown
      >;
    } catch (error) {
      throw new Error(
        `ADC authentication mode is active, but failed to parse ${adcPath}: ${String(error)}`,
      );
    }
    if (parsed.type !== "authorized_user") {
      throw new Error(
        `ADC authentication mode requires type="authorized_user" in ${adcPath}, but found type="${String(parsed.type)}". Refusing to fall back to another credential type.`,
      );
    }
    return { path: adcPath, credentials: parsed };
  }

  if (config.authMode === "service-account") {
    if (!config.serviceAccountKeyPath) {
      throw new Error(
        "Service Account authentication mode is active, but serviceAccountKeyPath is not configured.",
      );
    }
    const keyPath = expandPath(config.serviceAccountKeyPath);
    if (!existsSync(keyPath)) {
      throw new Error(
        `Service Account authentication mode is active, but key file was not found at ${keyPath}.`,
      );
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(keyPath, "utf8")) as Record<
        string,
        unknown
      >;
    } catch (error) {
      throw new Error(
        `Service Account authentication mode failed to parse ${keyPath}: ${String(error)}`,
      );
    }
    if (
      parsed.type !== "service_account" ||
      typeof parsed.client_email !== "string" ||
      typeof parsed.private_key !== "string"
    ) {
      throw new Error(
        `Service Account authentication mode requires type="service_account" with client_email and private_key in ${keyPath}, but found type="${String(parsed.type)}".`,
      );
    }
    return { path: keyPath, credentials: parsed };
  }

  // config.authMode === "impersonation"
  const target = config.impersonateServiceAccount?.trim();
  if (!target || !isValidServiceAccountEmail(target)) {
    throw new Error(
      "Impersonation authentication mode is active, but impersonateServiceAccount is missing or invalid.",
    );
  }
  const sourcePath = resolveImpersonationSourcePath(
    config.serviceAccountKeyPath,
  );
  if (!sourcePath || !existsSync(sourcePath)) {
    throw new Error(
      `Impersonation authentication mode for ${target} has no source credentials at ${sourcePath ?? "ADC"}. Configure a source key or run: gcloud auth application-default login`,
    );
  }
  const impersonatedPath = writeImpersonatedAdcFile(target, sourcePath);
  if (!impersonatedPath || !existsSync(impersonatedPath)) {
    throw new Error(
      `Impersonation authentication mode failed to generate impersonated credentials for ${target} from ${sourcePath}.`,
    );
  }
  const parsed = JSON.parse(readFileSync(impersonatedPath, "utf8")) as Record<
    string,
    unknown
  >;
  const expectedUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${target}:generateAccessToken`;
  if (
    parsed.type !== "impersonated_service_account" ||
    parsed.service_account_impersonation_url !== expectedUrl
  ) {
    throw new Error(
      `Impersonation credential file ${impersonatedPath} does not match target ${target}.`,
    );
  }
  return { path: impersonatedPath, credentials: parsed };
}

export function applyEnvironment(config: ResolvedVertexConfig): void {
  // An installed but inactive provider must not alter other extensions' credentials.
  if (!config.project) return;
  process.env.GOOGLE_CLOUD_PROJECT = config.project;
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = config.project;
  process.env.GCLOUD_PROJECT = config.project;
  process.env.GOOGLE_CLOUD_LOCATION = config.location;
  process.env.CLOUD_ML_REGION = config.location;
  // VERTEX_REGION and VERTEX_IMPERSONATE_SERVICE_ACCOUNT also configure standalone search.
  // Read them as fallbacks but never change another extension's target or identity.

  // Never mutate global process.env.PI_CACHE_RETENTION; anthropic-vertex sets
  // cacheRetention and promptCache directly on its own models and requests.
  if (INITIAL_ENV.PI_CACHE_RETENTION !== undefined) {
    process.env.PI_CACHE_RETENTION = INITIAL_ENV.PI_CACHE_RETENTION;
  } else {
    delete process.env.PI_CACHE_RETENTION;
  }

  // Strictly bind GOOGLE_APPLICATION_CREDENTIALS to the selected mode so no
  // ambient shell variable can leak across modes.
  if (config.authMode === "adc") {
    rmSync(IMPERSONATED_ADC_FILE, { force: true });
    process.env.GOOGLE_APPLICATION_CREDENTIALS = resolveDefaultAdcPath();
  } else if (config.authMode === "service-account") {
    rmSync(IMPERSONATED_ADC_FILE, { force: true });
    process.env.GOOGLE_APPLICATION_CREDENTIALS = config.serviceAccountKeyPath
      ? expandPath(config.serviceAccountKeyPath)
      : "";
  } else {
    // impersonation
    if (config.impersonateServiceAccount) {
      const sourcePath = resolveImpersonationSourcePath(
        config.serviceAccountKeyPath,
      );
      const impersonatedPath = writeImpersonatedAdcFile(
        config.impersonateServiceAccount,
        sourcePath,
      );
      if (!impersonatedPath) {
        rmSync(IMPERSONATED_ADC_FILE, { force: true });
      }
      process.env.GOOGLE_APPLICATION_CREDENTIALS = IMPERSONATED_ADC_FILE;
    } else {
      rmSync(IMPERSONATED_ADC_FILE, { force: true });
      process.env.GOOGLE_APPLICATION_CREDENTIALS = IMPERSONATED_ADC_FILE;
    }
  }
}

export function getVertexBaseUrl(region: string): string {
  if (region === "eu" || region === "us")
    return `https://aiplatform.${region}.rep.googleapis.com`;
  if (region === "global") return "https://aiplatform.googleapis.com";
  return `https://${region}-aiplatform.googleapis.com`;
}

type GeminiVertexModel = Omit<Model<Api>, "provider" | "baseUrl"> & {
  promptCache?: { short?: number; long?: number };
};

export function getGoogleVertexModels(
  geminiCacheTtlSeconds: number = DEFAULT_GEMINI_CACHE_TTL_SECONDS,
): GeminiVertexModel[] {
  const ttl =
    Number.isFinite(geminiCacheTtlSeconds) && geminiCacheTtlSeconds > 0
      ? Math.floor(geminiCacheTtlSeconds)
      : 0;
  return getModels("google-vertex").map(
    ({ provider: _provider, baseUrl: _baseUrl, ...model }) => ({
      ...model,
      promptCache:
        GEMINI_CACHE_MODELS.has(model.id) && ttl > 0
          ? { short: ttl, long: ttl }
          : undefined,
    }),
  );
}

export function registerGoogleVertexProvider(
  pi: ExtensionAPI,
  project: string | undefined,
  baseUrl: string,
  geminiCacheTtlSeconds: number = DEFAULT_GEMINI_CACHE_TTL_SECONDS,
  resolveCredentialsFile: () => string = () =>
    resolveStrictCredentialsFile(currentConfig),
  billingLabels: Record<string, string> = {},
  observabilityLabels: Record<string, string> = {},
): void {
  if (!project) return;
  const googleVertexApi = getApiProvider("google-vertex");
  const models = getGoogleVertexModels(
    geminiCacheTtlSeconds,
  ) as unknown as ProviderModelConfig[];
  if (models.length === 0) return;

  // Keep `{location}` template on the model baseUrl so `@google/genai` computes
  // the regional/multi-regional Vertex endpoint (`eu` -> `aiplatform.eu.rep.googleapis.com`)
  // and prepends `v1/projects/<project>/locations/<location>/...` instead of
  // switching to `ResourceScope.COLLECTION`.
  const sdkTemplateBaseUrl = "https://{location}-aiplatform.googleapis.com";
  const obsHeaders = buildObservabilityHeaders(observabilityLabels);
  const hasObsHeaders = Object.keys(obsHeaders).length > 0;
  const hasBillingLabels = Object.keys(billingLabels).length > 0;

  pi.registerProvider("google-vertex", {
    baseUrl: sdkTemplateBaseUrl,
    apiKey: "$GOOGLE_CLOUD_PROJECT",
    api: "google-vertex",
    models,
    ...(googleVertexApi
      ? {
          streamSimple: (
            model: Model<Api>,
            context,
            options?: SimpleStreamOptions,
          ) => {
            const keyFilename = resolveCredentialsFile();
            const patchedModel = {
              ...model,
              baseUrl: sdkTemplateBaseUrl,
            };
            const mergedHeaders = hasObsHeaders
              ? { ...obsHeaders, ...options?.headers }
              : options?.headers;
            const onPayload = hasBillingLabels
              ? async (payload: unknown, m: Model<Api>) => {
                  const next = options?.onPayload
                    ? await options.onPayload(payload, m)
                    : undefined;
                  const target = (next !== undefined ? next : payload) as
                    | { config?: { labels?: Record<string, string> } }
                    | undefined;
                  if (target && typeof target === "object") {
                    const existingConfig = target.config ?? {};
                    target.config = {
                      ...existingConfig,
                      labels: {
                        ...billingLabels,
                        ...(existingConfig.labels ?? {}),
                      },
                    };
                  }
                  return target;
                }
              : options?.onPayload;
            return googleVertexApi.streamSimple(patchedModel, context, {
              ...options,
              ...(mergedHeaders ? { headers: mergedHeaders } : {}),
              ...(onPayload ? { onPayload } : {}),
              // Pass `<authenticated>` so Pi's google-vertex adapter uses GoogleAuth
              // with `keyFilename` instead of treating `$GOOGLE_CLOUD_PROJECT` as a Vertex API key.
              apiKey: "<authenticated>",
              env: {
                ...options?.env,
                GOOGLE_APPLICATION_CREDENTIALS: keyFilename,
              },
            });
          },
        }
      : {}),
  });
}

function registerAllVertexProviders(
  pi: ExtensionAPI,
  config: ResolvedVertexConfig,
): void {
  if (!config.project) return webSearch.sync();
  const baseUrl = getVertexBaseUrl(config.location);
  const strictResolver = () => resolveStrictCredentialsFile(config);
  const anthropicLabelHeaders = buildAnthropicLabelHeaders(
    config.billingLabels,
    config.observabilityLabels,
  );
  registerGoogleVertexProvider(
    pi,
    config.project,
    baseUrl,
    config.geminiCacheTtlSeconds,
    strictResolver,
    config.billingLabels,
    config.observabilityLabels,
  );
  registerAnthropicVertexProvider(
    pi,
    config.project,
    config.location,
    baseUrl,
    config.anthropicCacheTtl,
    strictResolver,
    anthropicLabelHeaders,
  );
  const access = vertexAccess(config.project, config.location, () => resolveStrictCredentials(config).credentials);
  webSearch.sync({
    access,
    billingLabels: config.billingLabels,
    geminiHeaders: buildObservabilityHeaders(config.observabilityLabels),
    claudeHeaders: anthropicLabelHeaders,
  });
  extraModels.sync(access);
}

function readSetupConfig(): VertexSetupConfig {
  return {
    ...readJsonConfig(LEGACY_ANTHROPIC_CONFIG_FILE),
    ...readJsonConfig(CONFIG_FILE),
  };
}

function readJsonConfig(path: string): VertexSetupConfig {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as VertexSetupConfig;
  } catch (error) {
    console.warn(
      `[pi-gcp-agent-platform] ignoring invalid config ${path}: ${String(error)}`,
    );
    return {};
  }
}

function writeSetupConfig(config: VertexSetupConfig): void {
  const billingLabels = normalizeBillingLabels(config.billingLabels);
  const observabilityLabels = normalizeObservabilityLabels(
    config.observabilityLabels,
  );
  const payload: VertexSetupConfig = {
    project: config.project,
    location: config.location,
    authMode: config.authMode,
    ...(config.serviceAccountKeyPath
      ? { serviceAccountKeyPath: config.serviceAccountKeyPath }
      : {}),
    ...(config.impersonateServiceAccount
      ? { impersonateServiceAccount: config.impersonateServiceAccount }
      : {}),
    anthropicCacheTtl: config.anthropicCacheTtl,
    geminiCacheTtlSeconds: config.geminiCacheTtlSeconds,
    ...(Object.keys(billingLabels).length > 0 ? { billingLabels } : {}),
    ...(Object.keys(observabilityLabels).length > 0
      ? { observabilityLabels }
      : {}),
  };
  writeSecureFile(CONFIG_FILE, `${JSON.stringify(payload, null, 2)}\n`);
}

export function checkCredentials(
  config: ResolvedVertexConfig = currentConfig,
): {
  ok: boolean;
  message: string;
} {
  try {
    const credPath = resolveStrictCredentialsFile(config);
    const parsed = JSON.parse(readFileSync(credPath, "utf8")) as Record<
      string,
      unknown
    >;
    if (config.authMode === "adc") {
      return {
        ok: true,
        message: `Google ADC (authorized_user) verified at ${credPath}.`,
      };
    }
    if (config.authMode === "service-account") {
      return {
        ok: true,
        message: `Service Account key verified (${String(parsed.client_email)} at ${credPath}).`,
      };
    }
    const sourceType =
      typeof parsed.source_credentials === "object" &&
      parsed.source_credentials !== null
        ? String(
            (parsed.source_credentials as Record<string, unknown>).client_email ??
              (parsed.source_credentials as Record<string, unknown>).type ??
              "ADC",
          )
        : "ADC";
    return {
      ok: true,
      message: `Service Account impersonation verified for ${config.impersonateServiceAccount} (source: ${sourceType}).`,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function runApplicationDefaultLogin(): void {
  const env = { ...process.env };
  delete env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  const result = spawnSync("gcloud", ["auth", "application-default", "login"], {
    stdio: "inherit",
    env,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error("gcloud not found on Pi's PATH. Install the Google Cloud CLI, verify gcloud --version, then restart Pi from that terminal.");
  }
  if (result.error || result.status !== 0) throw new Error("Google Cloud login did not complete. Run gcloud auth application-default login in a terminal.");
}

export function parseSetupArgs(
  args: string,
): Partial<VertexSetupConfig> & { trackingId?: string } {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const parsed: ReturnType<typeof parseSetupArgs> = {};
  const positional: string[] = [];

  const applyFlag = (flag: string, value: string): void => {
    switch (flag) {
      case "--auth":
        if (
          value === "adc" ||
          value === "service-account" ||
          value === "impersonation"
        ) {
          parsed.authMode = value;
        }
        break;
      case "--key":
      case "--sa-key":
        parsed.serviceAccountKeyPath = value;
        parsed.authMode ??= "service-account";
        break;
      case "--impersonate":
        parsed.impersonateServiceAccount = value;
        parsed.authMode = "impersonation";
        break;
      case "--anthropic-ttl":
        if (value === "5m" || value === "1h" || value === "off") {
          parsed.anthropicCacheTtl = value;
        }
        break;
      case "--gemini-ttl":
        parsed.geminiCacheTtlSeconds =
          value === "off" ? 0 : Math.max(0, Number.parseInt(value, 10) || 0);
        break;
      case "--tracking-id":
        parsed.trackingId = value;
        break;
      case "--billing-label": {
        const sep = value.indexOf("=");
        if (sep > 0) {
          parsed.billingLabels = {
            ...parsed.billingLabels,
            [value.slice(0, sep)]: value.slice(sep + 1),
          };
        }
        break;
      }
      case "--observability-label": {
        const sep = value.indexOf("=");
        if (sep > 0) {
          parsed.observabilityLabels = {
            ...parsed.observabilityLabels,
            [value.slice(0, sep)]: value.slice(sep + 1),
          };
        }
        break;
      }
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--clear-labels") {
      parsed.billingLabels = {};
      parsed.observabilityLabels = {};
      continue;
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      applyFlag(token.slice(0, eqIdx), token.slice(eqIdx + 1));
    } else if (tokens[i + 1] !== undefined) {
      applyFlag(token, tokens[++i]!);
    }
  }

  if (positional[0]) parsed.project = positional[0];
  if (positional[1]) parsed.location = positional[1];
  return parsed;
}

function formatGeminiTtl(seconds: number): string {
  return seconds > 0 ? `${seconds}s` : "off";
}

function describeAuth(config: ResolvedVertexConfig): string {
  if (config.authMode === "service-account") {
    return `Service Account key (${config.serviceAccountKeyPath ?? "no key file"})`;
  }
  if (config.authMode === "impersonation") {
    return `impersonate ${config.impersonateServiceAccount ?? "no target"} (source: ${config.serviceAccountKeyPath ?? "ADC"})`;
  }
  return "Application Default Credentials";
}

function promptAnthropicTtl(
  ctx: ExtensionCommandContext,
  current: AnthropicCacheTtl,
): Promise<AnthropicCacheTtl | undefined> {
  return promptChoice<AnthropicCacheTtl>(
    ctx,
    "Claude prompt cache TTL",
    [
      { value: "5m", label: "5m (short — 1.25x write, 90-95% read discount)" },
      { value: "1h", label: "1h (long — 2.0x write, 90-95% read discount)" },
      { value: "off", label: "off (disable prompt caching)" },
    ],
    current,
  );
}

async function promptGeminiTtl(
  ctx: ExtensionCommandContext,
  current: number,
): Promise<number | undefined> {
  const presets: Choice<number | "custom">[] = [
    { value: 300, label: "300s (5m)" },
    { value: 600, label: "600s (10m)" },
    { value: 1800, label: "1800s (30m)" },
    { value: 3600, label: "3600s (1h)" },
    { value: 0, label: "off (disable cache warming)" },
  ];
  if (!presets.some((preset) => preset.value === current)) {
    presets.unshift({ value: current, label: `${current}s` });
  }
  const choice = await promptChoice<number | "custom">(
    ctx,
    "Gemini cache warming TTL",
    [...presets, { value: "custom", label: "custom (enter seconds)" }],
    current,
  );
  if (choice !== "custom") return choice;

  const input = await promptText(
    ctx,
    "Gemini cache TTL in seconds (0 to disable)",
    String(current),
  );
  if (input === undefined) return undefined;
  if (!/^\d+$/.test(input)) {
    ctx.ui.notify("Enter the cache TTL as a whole number of seconds.", "error");
    return undefined;
  }
  return Number.parseInt(input, 10);
}

async function promptProject(
  ctx: ExtensionCommandContext,
): Promise<string | undefined> {
  const input = await promptText(
    ctx,
    "Google Cloud project ID",
    currentConfig.project,
  );
  if (input === undefined) return undefined;
  const project = input || currentConfig.project;
  if (!project) ctx.ui.notify("A Google Cloud project ID is required.", "error");
  return project;
}

async function promptLocation(
  ctx: ExtensionCommandContext,
): Promise<string | undefined> {
  const input = await promptText(
    ctx,
    "Google Cloud location (eu, global, us, ...)",
    currentConfig.location,
  );
  return input === undefined ? undefined : input || currentConfig.location;
}

function promptAuthMode(
  ctx: ExtensionCommandContext,
  current: AuthMode | undefined,
): Promise<AuthMode | undefined> {
  return promptChoice<AuthMode>(
    ctx,
    "Google Cloud authentication method",
    [
      { value: "adc", label: "adc (Application Default Credentials)" },
      {
        value: "service-account",
        label: "service-account (Service Account JSON key file)",
      },
      {
        value: "impersonation",
        label: "impersonation (Impersonate a Service Account)",
      },
    ],
    current,
  );
}

/** Asks for the details `authMode` needs. Returns undefined when cancelled or invalid. */
async function promptAuthDetails(
  ctx: ExtensionCommandContext,
  authMode: AuthMode,
): Promise<Partial<VertexSetupConfig> | undefined> {
  if (authMode === "adc") return { authMode };

  if (authMode === "service-account") {
    const keyPath = await promptText(
      ctx,
      "Service Account JSON key file path",
      currentConfig.serviceAccountKeyPath,
      "Example: ~/.config/gcp-agent/key.json",
    );
    if (keyPath === undefined) return undefined;
    if (!keyPath) {
      ctx.ui.notify(
        "Service Account JSON key file path is required for service-account auth mode.",
        "error",
      );
      return undefined;
    }
    return { authMode, serviceAccountKeyPath: keyPath };
  }

  const target = await promptText(
    ctx,
    "Target Service Account email to impersonate",
    currentConfig.impersonateServiceAccount,
    "Example: sa-name@my-project.iam.gserviceaccount.com",
  );
  if (target === undefined) return undefined;
  if (!isValidServiceAccountEmail(target)) {
    ctx.ui.notify(
      "Valid target Service Account email (<name>@<project>.iam.gserviceaccount.com) is required for impersonation mode.",
      "error",
    );
    return undefined;
  }
  // A key saved for service-account mode is a different identity than the
  // impersonation source, so it is only offered when impersonation is active.
  const sourceKey = await promptText(
    ctx,
    "Source Service Account JSON key file",
    currentConfig.authMode === "impersonation"
      ? currentConfig.serviceAccountKeyPath
      : undefined,
    "Leave empty to use Application Default Credentials",
  );
  if (sourceKey === undefined) return undefined;
  return {
    authMode,
    impersonateServiceAccount: target,
    serviceAccountKeyPath: sourceKey || undefined,
  };
}

async function promptTrackingId(
  ctx: ExtensionCommandContext,
): Promise<Partial<VertexSetupConfig> | undefined> {
  const input = await promptText(
    ctx,
    "Tracking ID",
    getTrackingId(currentConfig),
    "Pseudonymous ID sent with Claude and Gemini requests to attribute usage. Leave empty to remove it.",
  );
  if (input === undefined) return undefined;
  if (input && !isValidTrackingId(input)) {
    ctx.ui.notify(INVALID_TRACKING_ID_MESSAGE, "error");
    return undefined;
  }
  return withTrackingId(currentConfig, input || undefined);
}

function applySetup(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  patch: Partial<VertexSetupConfig>,
): void {
  const updated = updateSavedConfig(patch);
  registerAllVertexProviders(pi, updated);
  updateStatus(ctx, updated);
}

/** Offers the gcloud login when the active auth mode depends on missing ADC. */
async function offerAdcLogin(ctx: ExtensionCommandContext): Promise<void> {
  const needsAdc =
    currentConfig.authMode === "adc" ||
    (currentConfig.authMode === "impersonation" &&
      !currentConfig.serviceAccountKeyPath);
  if (!ctx.hasUI || !needsAdc || checkCredentials().ok) return;
  const runLogin = await ctx.ui.confirm(
    "Google ADC is not configured",
    "Run `gcloud auth application-default login` now?",
  );
  if (runLogin) {
    try {
      runApplicationDefaultLogin();
      applyEnvironment(currentConfig);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : "Google Cloud login failed.", "error");
    }
  }
}

function notifySetup(ctx: ExtensionCommandContext): void {
  const credentials = checkCredentials();
  ctx.ui.notify(
    [
      "Google Cloud setup",
      `project: ${currentConfig.project}`,
      `location: ${currentConfig.location} (${getVertexBaseUrl(currentConfig.location)})`,
      `auth: ${describeAuth(currentConfig)}`,
      `Claude cache: ${currentConfig.anthropicCacheTtl}`,
      `Gemini cache: ${formatGeminiTtl(currentConfig.geminiCacheTtlSeconds)}`,
      `tracking ID: ${getTrackingId(currentConfig) ?? "not set"}`,
      credentials.message,
    ].join("\n"),
    credentials.ok ? "info" : "warning",
  );
}

/** Lists the active setup. Each row opens its editor and saves on submit. */
async function runSetupMenu(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
): Promise<boolean> {
  let changed = false;
  for (;;) {
    const credentialsHint = checkCredentials().ok ? "" : " — credentials not ready";
    const rows: {
      name: string;
      value: string;
      edit: () => Promise<Partial<VertexSetupConfig> | undefined>;
    }[] = [
      {
        name: "Project",
        value: currentConfig.project ?? "not set",
        edit: async () => {
          const project = await promptProject(ctx);
          return project ? { project } : undefined;
        },
      },
      {
        name: "Location",
        value: currentConfig.location,
        edit: async () => {
          const location = await promptLocation(ctx);
          return location ? { location } : undefined;
        },
      },
      {
        name: "Authentication",
        value: `${describeAuth(currentConfig)}${credentialsHint}`,
        edit: async () => {
          const authMode = await promptAuthMode(ctx, currentConfig.authMode);
          return authMode ? promptAuthDetails(ctx, authMode) : undefined;
        },
      },
      ...extraModels.rows(ctx),
      webSearch.row(ctx),
      {
        name: "Claude cache",
        value: currentConfig.anthropicCacheTtl,
        edit: async () => {
          const ttl = await promptAnthropicTtl(
            ctx,
            currentConfig.anthropicCacheTtl,
          );
          return ttl ? { anthropicCacheTtl: ttl } : undefined;
        },
      },
      {
        name: "Gemini cache",
        value: formatGeminiTtl(currentConfig.geminiCacheTtlSeconds),
        edit: async () => {
          const ttl = await promptGeminiTtl(
            ctx,
            currentConfig.geminiCacheTtlSeconds,
          );
          return ttl === undefined ? undefined : { geminiCacheTtlSeconds: ttl };
        },
      },
      {
        name: "Tracking ID",
        value: getTrackingId(currentConfig) ?? "not set",
        edit: () => promptTrackingId(ctx),
      },
    ];
    const labels = rows.map((row) => `${row.name.padEnd(16)}${row.name.length >= 16 ? " " : ""}${row.value}`);
    const selected = await ctx.ui.select(
      `Google Cloud setup · ${extraModels.codemodeStatus()}`,
      [...labels, "Done"],
    );
    const row = selected === undefined ? undefined : rows[labels.indexOf(selected)];
    if (!row) return changed;
    const patch = await row.edit();
    if (!patch) continue;
    applySetup(pi, ctx, patch);
    changed = true;
    if (patch.authMode) await offerAdcLogin(ctx);
  }
}

function registerSetupCommand(pi: ExtensionAPI): void {
  const usage =
    "Usage: /gcp-setup [<google-cloud-project> [location]] [--auth adc|service-account|impersonation] [--key <path>] [--impersonate <sa-email>] [--anthropic-ttl 5m|1h|off] [--gemini-ttl <seconds|off>] [--tracking-id <id|off>]";

  const handler = async (args: string, ctx: ExtensionCommandContext) => {
    if (args.trim().length === 0) {
      if (!ctx.hasUI) {
        if (currentConfig.project) notifySetup(ctx);
        else ctx.ui.notify(usage, "error");
        return;
      }
      const changed = await runSetupMenu(pi, ctx);
      if (changed && currentConfig.project) notifySetup(ctx);
      return;
    }

    const { trackingId, ...cli } = parseSetupArgs(args);
    if (!cli.project && !currentConfig.project) {
      ctx.ui.notify(usage, "error");
      return;
    }
    if (trackingId && trackingId !== "off" && !isValidTrackingId(trackingId)) {
      ctx.ui.notify(INVALID_TRACKING_ID_MESSAGE, "error");
      return;
    }

    const patch: Partial<VertexSetupConfig> = { ...cli };
    // Selecting impersonation without a key means ADC is the source identity.
    if (cli.authMode === "impersonation" && !cli.serviceAccountKeyPath) {
      patch.serviceAccountKeyPath = undefined;
    }
    if (trackingId) {
      Object.assign(
        patch,
        withTrackingId(
          {
            billingLabels: cli.billingLabels ?? currentConfig.billingLabels,
            observabilityLabels:
              cli.observabilityLabels ?? currentConfig.observabilityLabels,
          },
          trackingId === "off" ? undefined : trackingId,
        ),
      );
    }
    applySetup(pi, ctx, patch);
    await offerAdcLogin(ctx);
    notifySetup(ctx);
  };

  pi.registerCommand("gcp-setup", {
    description:
      "Configure Google Cloud project, location, auth, models, web search, caching and tracking ID",
    handler,
  });
  for (const alias of ["setup-gemini-vertexai", "setup-vertexai"]) {
    pi.registerCommand(alias, { description: "Alias for /gcp-setup", handler });
  }
}

function registerCacheCommand(pi: ExtensionAPI): void {
  const setAnthropicTtl = (
    ctx: ExtensionCommandContext,
    ttl: AnthropicCacheTtl,
  ) => {
    applySetup(pi, ctx, { anthropicCacheTtl: ttl });
    ctx.ui.notify(`Claude prompt cache TTL set to ${ttl}.`, "info");
  };
  const setGeminiTtl = (ctx: ExtensionCommandContext, seconds: number) => {
    applySetup(pi, ctx, { geminiCacheTtlSeconds: seconds });
    ctx.ui.notify(
      `Gemini cache TTL set to ${formatGeminiTtl(seconds)}.`,
      "info",
    );
  };

  const handler = async (args: string, ctx: ExtensionCommandContext) => {
    const [subcommand, value] = args
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    if (subcommand === "status") {
      ctx.ui.notify(
        `Cache TTLs — Claude: ${currentConfig.anthropicCacheTtl} | Gemini (${[...GEMINI_CACHE_MODELS].join(", ")}): ${formatGeminiTtl(currentConfig.geminiCacheTtlSeconds)}`,
        "info",
      );
      return;
    }

    if (subcommand === "anthropic") {
      if (value !== "5m" && value !== "1h" && value !== "off") {
        ctx.ui.notify("Usage: /gcp-cache anthropic <5m|1h|off>", "error");
        return;
      }
      setAnthropicTtl(ctx, value);
      return;
    }

    if (subcommand === "gemini") {
      if (!value || !/^(off|\d+s?)$/.test(value)) {
        ctx.ui.notify(
          "Usage: /gcp-cache gemini <seconds|off> (e.g., 300, 600, 1800, 3600, off)",
          "error",
        );
        return;
      }
      setGeminiTtl(ctx, value === "off" ? 0 : Number.parseInt(value, 10));
      return;
    }

    if (subcommand || !ctx.hasUI) {
      ctx.ui.notify(
        "Usage: /gcp-cache [status | anthropic <5m|1h|off> | gemini <seconds|off>]",
        "info",
      );
      return;
    }

    const target = await promptChoice<"anthropic" | "gemini">(
      ctx,
      "Google Cloud cache TTLs",
      [
        {
          value: "anthropic",
          label: `Claude — ${currentConfig.anthropicCacheTtl}`,
        },
        {
          value: "gemini",
          label: `Gemini — ${formatGeminiTtl(currentConfig.geminiCacheTtlSeconds)}`,
        },
      ],
      undefined,
    );
    if (target === "anthropic") {
      const ttl = await promptAnthropicTtl(ctx, currentConfig.anthropicCacheTtl);
      if (ttl) setAnthropicTtl(ctx, ttl);
    } else if (target === "gemini") {
      const ttl = await promptGeminiTtl(ctx, currentConfig.geminiCacheTtlSeconds);
      if (ttl !== undefined) setGeminiTtl(ctx, ttl);
    }
  };

  pi.registerCommand("gcp-cache", {
    description: "View or change prompt cache TTLs for Claude and Gemini",
    handler,
  });
  pi.registerCommand("vertex-cache", {
    description: "Alias for /gcp-cache",
    handler,
  });
}
