# Google Cloud AI Platform for Pi

[![npm version](https://img.shields.io/npm/v/@nilskluewer/pi-gcp-agent-platform?style=for-the-badge)](https://www.npmjs.com/package/@nilskluewer/pi-gcp-agent-platform)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

Use Claude and Gemini chat on Google Cloud Vertex AI. Enable native web search, image generation and Gemini Decision classifiers independently in `/gcp-setup`. The package name remains `@nilskluewer/pi-gcp-agent-platform`.

![Google Cloud setup with Codemode active, image and decision models selected, web search off, authentication, cache settings and tracking ID](./assets/gcp-setup.png)

**Three authentication methods for Claude and Gemini on Vertex AI:**

- **ADC** — sign in with your Google user account.
- **Service Account JSON key** — select your key file.
- **Service Account impersonation** — select a target Service Account and source credentials.

Run `/gcp-setup` to choose a method. If the selected credentials fail, requests stop instead of falling back to another authentication method.

**Upgrading to 1.0:** Existing chat, authentication and cache settings are preserved. Image generation, previously registered automatically, now starts **off**. Select a model to enable it. [Patch notes](./PATCH_NOTES.md).

## Overview

The extension registers these model providers in Pi:

- `anthropic-vertex` uses Anthropic's `AnthropicVertex` client for Claude.
- `google-vertex` uses pi's native Google Vertex provider for Gemini.
- `google-vertex-images` is the optional Pi image provider.
- `google-vertex-decisions` is the optional Pi classifier provider.

All four and the optional `gcp_web_search` tool use the selected project, location and credentials. Cache settings apply to chat only. The status line appears only for an active Vertex chat model.

## Gallery

### Choose how to authenticate

Use Application Default Credentials, a Service Account JSON key, or Service Account impersonation.

![Vertex AI setup with ADC, Service Account JSON key, and Service Account impersonation](./assets/authentication-setup.png)

### Control Claude prompt caching

![Claude prompt cache TTL choices: 5 minutes, 1 hour, or off](./assets/claude-cache.png)

### Control Gemini cache warming

![Gemini cache warming TTL choices from 5 minutes to 1 hour, off, or custom](./assets/gemini-cache.png)

### Attribute usage with a tracking ID

![Tracking ID prompt with the current value ready to edit](./assets/tracking-id.png)

## Getting Started

```bash
pi install npm:@nilskluewer/pi-gcp-agent-platform
pi
/gcp-setup
/model google-vertex/gemini-3.5-flash-lite
```

Select Claude in the same session:

```text
/model anthropic-vertex/claude-opus-5-5
```

`/setup-gemini-vertexai` and `/setup-vertexai` are aliases for `/gcp-setup`. `/vertex-cache` is an alias for `/gcp-cache`.

## Structure

```text
.
├── extensions/
│   └── gcp-agent-platform/
│       ├── index.ts       # shared setup, auth, caching, and provider registration
│       ├── prompts.ts     # dialogs that show the current value of a setting
│       ├── anthropic.ts   # AnthropicVertex adapter for Claude
│       ├── images.ts      # strict Vertex credentials for non-chat requests
│       ├── catalog.ts     # live model discovery and regional endpoints
│       ├── google-models.ts # image and decision payloads and cost estimates
│       ├── capabilities.ts # opt-in settings, providers and deferred image tool
│       └── search/        # Vertex search tool, regional catalogs and provider adapters
├── scripts/
│   ├── setup.test.mjs     # setup and cache command tests
│   └── smoke.mjs          # package smoke test
├── LICENSE
├── README.md
└── package.json
```

## Setup and Authentication

### Requirements

- A Google Cloud project with the Vertex AI API enabled.
- Claude and/or Gemini models enabled in Vertex AI / Gemini Enterprise Agent Platform.
- `gcloud` installed when you use Application Default Credentials (`adc`).

### Run `/gcp-setup`

`/gcp-setup` always opens the settings menu. Without a project, providers and the status line stay inactive. Select any row to change it; submitted edits save immediately. Escape cancels the current prompt. The Gemini Developer API for web search does not require this package.

Example with Codemode active and both optional models enabled:

```text
Google Cloud setup · Codemode: Active

→ Project         demo-project
  Location        global
  Authentication  Application Default Credentials
  Image generation gemini-3.1-flash-lite-image
  Decision models gemini-decision-2
  Web search      Off
  Claude cache    5m
  Gemini cache    300s
  Tracking ID     not set
  Done
```

Each change is saved when you submit it. Arguments skip the menu and change only what they name:

```text
/gcp-setup my-project-id eu
/gcp-setup --auth adc
/gcp-setup --tracking-id ctd-7f93b12a0001
```

The configuration is saved to:

```text
~/.pi/agent/gcp-agent-platform.json
```

### Authentication Options

`/gcp-setup` supports three authentication modes:

1. **Application Default Credentials (`adc`)**
   Uses standard Google Application Default Credentials from `gcloud`:
   ```bash
   gcloud auth application-default login
   ```
2. **Service Account JSON Key (`service-account`)**
   Provide the path to a service account JSON key file (for example, `~/.config/gcp-agent/key.json`). The extension sets `GOOGLE_APPLICATION_CREDENTIALS` automatically.
3. **Service Account Impersonation (`impersonation`)**
   Provide a target service account email (for example, `sa@project.iam.gserviceaccount.com`) and an optional source key file (or use your default ADC as the source). The extension generates `~/.pi/agent/gcp-agent-platform-impersonated-adc.json` (`type: "impersonated_service_account"`) and points `GOOGLE_APPLICATION_CREDENTIALS` to it so Gemini, Claude, and Image generation use the impersonated credentials automatically.

### Environment Variables

Project and location environment variables override the saved setup at startup. An explicitly saved authentication method takes precedence over ambient credentials. The credential and cache variables below provide defaults when the corresponding saved settings are absent:

| Name | Description | Default |
|------|-------------|---------|
| `GOOGLE_CLOUD_PROJECT` | Google Cloud project ID. | Saved setup value |
| `ANTHROPIC_VERTEX_PROJECT_ID` | Claude-compatible project ID fallback. | Optional |
| `GCLOUD_PROJECT` | Google Cloud project ID fallback. | Optional |
| `GOOGLE_CLOUD_LOCATION` | Vertex region or multi-region. | Saved setup value or `eu` |
| `CLOUD_ML_REGION` | Region fallback. | Optional |
| `VERTEX_REGION` | Additional region fallback. | Optional |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to service account JSON key or generated impersonated ADC file. | Saved key path or generated impersonation file |
| `VERTEX_IMPERSONATE_SERVICE_ACCOUNT` | Target email fallback when impersonation mode is explicitly configured. Does not select impersonation mode by itself. | Saved `impersonateServiceAccount` |
| `PI_CACHE_RETENTION` | Anthropic prompt-cache retention (`short` or `long`). | Saved `anthropicCacheTtl` (`5m`) |

The package reads the former Anthropic Vertex setup file (`~/.pi/agent/anthropic-vertex-enterprise-agent-platform.json`) as a migration fallback, and writes new configuration to `~/.pi/agent/gcp-agent-platform.json`.

## Prompt & Context Caching TTLs

Configure caching with `/gcp-setup` or `/gcp-cache`.

### Anthropic Claude 5.5 Models (`claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`)

Claude models on Vertex AI use explicit `cache_control` breakpoints together with pi's background `CacheWarmer`.

Configurable TTL tiers:

- `5m` (`short`, default): 300s TTL, 1.25x cache write cost, 90-95% cache read discount ($0.01 / $0.10 / $0.20 per 1M tokens).
- `1h` (`long`): 3600s TTL (`ttl: "1h"`), 2.0x cache write cost, 90-95% cache read discount.
- `off`: Disables prompt caching.

### Gemini Models (`gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-4-argon`)

Gemini models on Vertex AI use **Implicit Context Caching**:

- $0 cache write cost.
- 90% cache read discount on `gemini-3.5-flash-lite` ($0.03 per 1M tokens) and `gemini-3.8-flash` ($0.075 per 1M tokens).
- 95% cache read discount on `gemini-4-argon` ($0.10 per 1M tokens).
- The extension configures the `promptCache` TTL in seconds (default `300` seconds / 5m, custom seconds, or `off`) on `gemini-3.5-flash-lite`, `gemini-3.8-flash`, and `gemini-4-argon` so pi's `CacheWarmer` keeps the implicit prefix cache warm.

### `/gcp-cache` Command Usage

```text
/gcp-cache
/gcp-cache status
/gcp-cache anthropic 1h
/gcp-cache gemini 300
```

### Example `~/.pi/agent/gcp-agent-platform.json`

```json
{
  "project": "my-gcp-project",
  "location": "eu",
  "authMode": "impersonation",
  "serviceAccountKeyPath": "~/.config/gcp-agent/source-key.json",
  "impersonateServiceAccount": "vertex-agent@my-gcp-project.iam.gserviceaccount.com",
  "anthropicCacheTtl": "1h",
  "geminiCacheTtlSeconds": 300,
  "billingLabels": {
    "app": "pi",
    "component": "team-analytics"
  },
  "observabilityLabels": {
    "ctd-user": "ctd-7f93b12a0001"
  }
}
```

## Tracking ID

A tracking ID attributes Claude and Gemini usage to a pseudonymous user, for example in a cost dashboard. Set it with **Tracking ID** in `/gcp-setup` or with a flag:

```text
/gcp-setup --tracking-id ctd-7f93b12a0001
/gcp-setup --tracking-id off
```

Use 1-63 lowercase letters, digits, hyphens, or underscores, and no personal data. The ID is stored as two of the labels described below:

| Setting | Label | Where it appears |
|---------|-------|------------------|
| `observabilityLabels` | `ctd-user=<id>` | Vertex AI inference logs |
| `billingLabels` | `component=<id>`, plus `app=pi` when `app` is not set | Cloud Billing |

Image and decision requests do not send labels. Run `/reload` after editing the configuration file by hand.

## Custom Metadata Labels (Billing & Inference Logs)

You can attach Google Cloud Vertex AI custom labels to every Gemini and Claude request via `~/.pi/agent/gcp-agent-platform.json` or CLI flags on `/gcp-setup`:

- **`billingLabels`** (`--billing-label key=value`): forwarded to Cloud Billing (pay-as-you-go) via `config.labels` on Gemini and base64-encoded `X-Vertex-AI-Labels` header on Claude (`rawPredict` / `streamRawPredict`). Keys and values follow Google's lowercase `[a-z0-9_-]` rules (no PII).
- **`observabilityLabels`** (`--observability-label key=value`): sent as `x-goog-agent-platform-observability-label-<key>: <value>` headers on both Gemini and Claude so requests appear in `aiplatform.googleapis.com/inference_request` logs under `jsonPayload.httpHeaders`.
- Use `--clear-labels` with `/gcp-setup` to remove saved labels, including the tracking ID.

## Endpoints and Model Availability

| Location | Endpoint |
|----------|----------|
| `global` | `https://aiplatform.googleapis.com` |
| `eu` | `https://aiplatform.eu.rep.googleapis.com` |
| `us` | `https://aiplatform.us.rep.googleapis.com` |
| other regions | `https://<region>-aiplatform.googleapis.com` |

Model availability depends on the selected location and the Google Cloud project. For example, some Gemini models available on `global` are not available in `eu`.

## Models

Use any Claude model exposed by pi's Anthropic catalog and available in the project:

```text
/model anthropic-vertex/claude-opus-5-5
/model anthropic-vertex/claude-sonnet-5-5
/model anthropic-vertex/claude-haiku-5-5
```

Use any Gemini model exposed by pi's Google Vertex catalog and available in the project:

```text
/model google-vertex/gemini-3.5-flash-lite
/model google-vertex/gemini-3.8-flash
/model google-vertex/gemini-4-argon
```

### Native web search

Open `/gcp-setup` and select **Web search**. Search starts **Off**. It does not change chat requests or replace other extensions' `web_search` tools.

- **Follow active model** uses the exact ID of a supported `google-vertex` or `anthropic-vertex` chat model. Switching to another provider hides `gcp_web_search`.
- **Select Gemini model** uses [Google Search grounding](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/grounding/grounding-with-google-search).
- **Select Claude model** uses [Claude's server-side web search](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/web-search). **Claude search limit** sets the maximum searches per request. The default is three. Gemini controls its own query count.

A fixed model works independently of the chat model. For example, choose `claude-haiku-5-5` for searches while chatting with Gemini. Confirm the selection to save it immediately. **Test search** asks before sending a public question about RFC 9110. A listed model does not prove access, quota or search support. The test requires an answer with web citations.

**Costs and privacy.** Once enabled, the agent can call `gcp_web_search` without further prompts. Each call sends the tool's question, not the full conversation, in a separate Vertex request. Inference and searches may incur charges. The selected location pins the inference endpoint, not external web processing. Queries can reach third parties outside that location. Leave search off if that is unacceptable.

The tool returns an answer, cited URLs, model, location, token counts when available, and either Gemini's query count or Claude's search request count. These are not invoices. The extension never retries through another model, region or credential. It does not continue a paused Claude turn or present an uncited answer as a successful search.

- Settings in `~/.pi/agent/google-vertex-search.json` are separate for each project and location. **Off** works offline. Run `/reload` in other sessions after changing settings.
- The picker refreshes the selected location's Vertex publisher catalog. Calls check the listing with a 15-minute cache. If a model is missing, choose a listed model rather than relying on a global fallback.
- For HTTP 429, check the project's prediction quota for the model and location. For Claude HTTP 400 or 403, also check VPC Service Controls and the `constraints/vertexai.allowedPartnerModelFeatures` organization policy for `publishers/anthropic:web_search`.

### Images and decisions (Pi 1.11+)

In `/gcp-setup`, select **Image generation** or **Decision models**. Choosing a model enables that capability until you select **Off**. Requests may incur charges; there are no per-request prompts. **Change model** fetches a fresh selection. Press Esc during loading to return without changing the model. The choices in `~/.pi/agent/google-vertex-capabilities.json` are separate for each project and location. Changing either does not copy permissions; switching back restores that pair's settings. Use `/reload` in other running sessions after changes.

The picker checks Google's [location matrix](https://docs.cloud.google.com/gemini/platform/resources/locations) for both capabilities and intersects image entries with the selected region's live publisher catalog. Decision models may be missing from Model Garden. The public matrix request contains no credentials, project or prompts. If a location can't be verified, requests fail closed. No global, cross-region or Developer API retry. Verification is cached for up to 15 minutes per session; project permissions and quota can still restrict use. The weekly CI job checks the live location table. Pi rejects model handles for another project or location even if both use the same model ID. Prices are standard estimates for recognized IDs, not invoices. New model IDs can be selectable before pricing is known; unpriced usage contributes no cost estimate. Pi omits image usage when Google does not report the image token count.

These models are **not** chat entries in `/model`. The `/gcp-setup` heading shows the live Codemode status without changing it. Start `pi --tools +codemode` for scripts, or `pi --tools +tool_search` to discover `vertex_generate_image`. The deferred tool accepts `prompt`, optional `size` and `aspectRatio`, and returns temporary image paths. Copy any files you want to keep. Extensions can also use Pi's model registry directly.

```js
// Codemode: a billable example using the selected model.
const [m] = await models.getAvailableOfType("image", "google-vertex-images");
if (!m) return "Enable images in /gcp-setup";
const r = await models.generateImages(m, { input: [{ type: "text", text: "A red fox" }] }, { aspectRatio: "16:9", size: "1K" });
if (r.stopReason !== "stop") return r.errorMessage;
for (const b of r.output) if (b.type === "image") image(b);
```

`image()` displays the result and saves a temporary file. Native options override the legacy `@aspect=` and `@size=` directives. For classification use `models.getAvailableOfType("classifier", "google-vertex-decisions")` and `models.classify()` with Pi's `bool`, `choice` or `score` questions. Text state and optional image inputs are supported. See [Pi Codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md#models) and [Google Decisions](https://docs.cloud.google.com/gemini/platform/models/capabilities/decisions/developer-guide).

Vertex AI does not support Anthropic's server-side `fallbacks` request parameter. The Claude adapter removes that Anthropic-only model metadata before sending requests.

## Run Without Installing

```bash
pi -e npm:@nilskluewer/pi-gcp-agent-platform
```

## Migration from the Standalone Packages

Use this package as the single canonical Vertex package. The former standalone Anthropic package is no longer needed in pi settings.

```bash
pi remove /path/to/pi-anthropic-vertex-enterprise-agent-platform
pi install npm:@nilskluewer/pi-gcp-agent-platform
```

For separate `web_search`, `web_research` and `web_fetch` tools use `pi-web-search-research-llm-gcp` (`/search-setup`, Google Cloud or Developer API). With both packages loaded, select **Google Cloud → Authentication → Use /gcp-setup** in web search settings to reuse this package’s ADC, service account or impersonation credentials. Review the project and location before saving. Changing either requires reselecting the target in `/search-setup`; search models stay independent. Standalone search still works without this package. For images and decisions with an AI Studio key instead of Vertex, use the separate `@nilskluewer/pi-gemini-developer-api` (`/gemini-setup`, no regional pinning). Neither is required here.

## Patch notes

See [PATCH_NOTES.md](./PATCH_NOTES.md) for release changes.

## License

MIT
