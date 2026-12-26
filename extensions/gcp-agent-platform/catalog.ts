import { isRetired, newestFirst, type ModelLifecycle } from "./model-policy.ts";

// The same source ships in both npm packages. No requests at extension load.
export type Kind = "image" | "classifier";
export type Access = { headers: () => Promise<Record<string, string>> } & (
  | { kind: "developer" }
  | { kind: "vertex"; project: string; location: string }
);
export type Entry = { id: string; name: string; kind: Kind; contextWindow?: number };
export const developerHost = "https://generativelanguage.googleapis.com";
export const matrixURL = "https://docs.cloud.google.com/gemini/platform/resources/locations?hl=en";
const validID = /^gemini-[a-z0-9][a-z0-9._-]*$/;

export function vertexHost(location: string) {
  if (location === "global") return "https://aiplatform.googleapis.com";
  if (location === "eu" || location === "us") return `https://aiplatform.${location}.rep.googleapis.com`;
  if (!/^[a-z][a-z0-9-]*[0-9]$/.test(location)) throw new Error("Invalid Google Cloud location. No fallback.");
  return `https://${location}-aiplatform.googleapis.com`;
}

export function modelBaseUrl(access: Access, entry: Entry) {
  if (access.kind === "developer") return developerHost;
  const { project, location } = access;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(project)) throw new Error("Invalid Google Cloud project ID.");
  const host = vertexHost(location);
  const path = `projects/${project}/locations/${location}`;
  return `${host}/${entry.kind === "classifier" ? "v1beta1" : "v1"}/${path}`;
}

export function endpoint(access: Access, entry: Entry) {
  if (!validID.test(entry.id)) throw new Error("Invalid model ID.");
  const decision = entry.kind === "classifier";
  const base = modelBaseUrl(access, entry);
  if (access.kind === "developer") return base + (decision ? "/v1beta/decisions" : `/v1beta/models/${entry.id}:generateContent`);
  return decision ? `${base}/decisions` : `${base}/publishers/google/models/${entry.id}:generateContent`;
}

export function requestError(status: number, location: string) {
  const hint = status === 429 ? "Quota or rate limit reached. Check quota and billing."
    : status === 401 || status === 403 ? "Check credentials and project permissions."
    : status === 404 ? "Model or endpoint unavailable. Refresh the selection in setup."
    : status === 400 ? "Check model options, input and project settings." : "Try again later.";
  return new Error(`Google ${location} (${status}): ${hint}`);
}

// Model Garden omits Decision models and some regional catalogs include global-only
// image models. Require an explicit Supported cell in Google's public location matrix.
export function regionalModels(html: string, location: string, kind: Kind): Entry[] {
  const entries = new Map<string, Entry>();
  let foundLocation = false;
  const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  for (const [table] of html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    const headers = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)];
    const column = headers.findIndex(h => text(h[1]).endsWith(`(${location})`));
    if (column < 1) continue;
    foundLocation = true;
    for (const [row] of table.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)) {
      const cells = [...row.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)];
      if (cells.length !== headers.length || !/aria-label=["']Supported["']/i.test(cells[column][1])) continue;
      const id = text(cells[0][2]).match(/\((gemini-[a-z0-9._-]+)\)/)?.[1];
      if (!id || (kind === "classifier" && !id.startsWith("gemini-decision-"))) continue;
      if (kind === "image" && !/-(?:image|nano-banana)(?:-|$)/.test(id)) continue;
      entries.set(id, { id, name: id, kind });
    }
  }
  if (!foundLocation) throw new Error(`Could not verify models in ${location}. No fallback.`);
  return newestFirst(entries.values(), entry => entry.id);
}

type Model = ModelLifecycle & {
  name?: string; displayName?: string; inputTokenLimit?: number;
  supportedGenerationMethods?: string[]; outputModalities?: string[];
};

export async function discover(access: Access, kind: Kind, signal?: AbortSignal): Promise<Entry[]> {
  const timeout = AbortSignal.timeout(15_000);
  const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error" as const };
  const vertex = access.kind === "vertex";
  let regional: Set<string> | undefined;
  if (vertex) {
    // Public metadata only. Never send credentials, project, location or input to the docs site.
    const res = await fetch(matrixURL, options);
    if (!res.ok) throw new Error(`Cannot verify the Google location matrix (${res.status}). No fallback.`);
    const entries = regionalModels(await res.text(), access.location, kind);
    if (kind === "classifier" || !entries.length) return entries;
    regional = new Set(entries.map(entry => entry.id));
  }
  const url = new URL(vertex ? `${vertexHost(access.location)}/v1beta1/publishers/google/models` : `${developerHost}/v1beta/models`);
  url.searchParams.set("pageSize", vertex ? "300" : "1000");
  // Some Node fetch caches return compressed catalog bytes without Content-Encoding.
  const headers = { ...await access.headers(), "Accept-Encoding": "identity" };
  const entries = new Map<string, Entry>();
  const tokens = new Set<string>();
  for (;;) {
    const response = await fetch(url, { ...options, headers, cache: "no-store" });
    if (!response.ok) throw requestError(response.status, vertex ? access.location : "Developer API");
    const page = await response.json() as { models?: Model[]; publisherModels?: Model[]; nextPageToken?: string };
    for (const model of (vertex ? page.publisherModels : page.models) ?? []) {
      const id = model.name?.split("/").pop();
      if (!id || !validID.test(id) || isRetired(model) || (regional && !regional.has(id))) continue;
      const methods = model.supportedGenerationMethods ?? [];
      if (kind === "classifier") {
        if (!methods.includes("createDecision")) continue;
      } else {
        if (!vertex && !methods.includes("generateContent")) continue;
        // Some catalogs have no modality field. Match model families, not versions.
        if (model.outputModalities ? !model.outputModalities.includes("IMAGE") : !/-(?:image|nano-banana)(?:-|$)/.test(id)) continue;
      }
      entries.set(id, { id, name: model.displayName ?? id, kind, contextWindow: model.inputTokenLimit });
    }
    if (!page.nextPageToken) break;
    if (tokens.has(page.nextPageToken)) throw new Error("Invalid Google catalog pagination.");
    tokens.add(page.nextPageToken);
    url.searchParams.set("pageToken", page.nextPageToken);
  }
  return newestFirst(entries.values(), entry => entry.id);
}
