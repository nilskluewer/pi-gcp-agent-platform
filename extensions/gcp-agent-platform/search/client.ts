import { requestError, vertexHost } from "../catalog.ts";
import type { VertexAccess } from "../images.ts";
import { isRetired, newestFirst, type ModelLifecycle } from "../model-policy.ts";
import { claudeResult, geminiResult, publisherOf, searchBody, type Publisher, type SearchResult } from "./providers.ts";

export type SearchTarget = {
  access: VertexAccess;
  billingLabels: Record<string, string>;
  geminiHeaders: Record<string, string>;
  claudeHeaders: Record<string, string>;
};

type CatalogPage = {
  publisherModels?: (ModelLifecycle & { name?: string })[];
  nextPageToken?: string;
};

// Only build URLs here, never from a model's baseUrl, a catalog entry's URL or
// caller input. In particular, do not broaden the companion package's event API.
export function searchClient(target: SearchTarget) {
  const { access } = target;
  const { project, location } = access;
  const catalogs = new Map<Publisher, { ids: string[]; expires: number }>();

  async function request(path: string, signal: AbortSignal, check: () => void,
    post?: { model: string; headers: Record<string, string>; body: unknown }) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(project)) throw new Error("Invalid Google Cloud project ID.");
    const host = vertexHost(location);
    signal.throwIfAborted();
    check();
    // GoogleAuth cannot cancel token refresh. Stop waiting without resuming
    // this request if the refresh eventually completes.
    const auth = await new Promise<Record<string, string>>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      access.headers().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
    // Settings, the active model or credentials can change during discovery or OAuth.
    signal.throwIfAborted();
    check();
    const response = await fetch(host + path, {
      method: post ? "POST" : "GET", redirect: "error", signal, cache: "no-store",
      headers: { ...post?.headers, ...auth, "Accept-Encoding": "identity", ...(post && { "Content-Type": "application/json" }) },
      body: post && JSON.stringify(post.body),
    });
    const label = `${post?.model ?? "catalog"} in ${location}`;
    if (!response.ok) {
      if (response.status === 404) catalogs.clear();
      if (post && response.status === 429) {
        throw new Error(`${label} (429): Check Vertex AI model quota and rate limits for this location. Model access alone does not grant quota.`);
      }
      if (post?.model.startsWith("claude-") && [400, 403].includes(response.status)) {
        throw new Error(`${label} (${response.status}): Check model access, VPC Service Controls and constraints/vertexai.allowedPartnerModelFeatures for publishers/anthropic:web_search.`);
      }
      throw requestError(response.status, label);
    }
    try { return await response.json(); }
    catch {
      signal.throwIfAborted();
      throw new Error(`Unreadable Google Cloud response for ${label}.`);
    }
  }

  async function catalog(publisher: Publisher, check: () => void, cancel?: AbortSignal, refresh = false) {
    const cached = catalogs.get(publisher);
    if (!refresh && cached && cached.expires > Date.now()) return cached.ids;
    catalogs.delete(publisher);
    const timeout = AbortSignal.timeout(15_000);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    const ids = new Set<string>();
    const tokens = new Set<string>();
    const params = new URLSearchParams({ pageSize: "300" });
    for (;;) {
      const page = await request(`/v1beta1/publishers/${publisher}/models?${params}`, signal, check) as CatalogPage;
      for (const model of page.publisherModels ?? []) {
        const id = model.name?.split("/").pop();
        if (id && publisherOf(id) === publisher && !isRetired(model)) ids.add(id);
      }
      if (!page.nextPageToken) break;
      if (tokens.has(page.nextPageToken)) throw new Error("Invalid search model catalog pagination.");
      tokens.add(page.nextPageToken);
      params.set("pageToken", page.nextPageToken);
    }
    signal.throwIfAborted();
    check();
    const sorted = publisher === "google" ? newestFirst(ids, id => id) : [...ids].reverse();
    catalogs.set(publisher, { ids: sorted, expires: Date.now() + 15 * 60_000 });
    return sorted;
  }

  async function run(model: string, query: string, maxUses: number, check: () => void, cancel?: AbortSignal): Promise<SearchResult> {
    const publisher = publisherOf(model);
    if (!publisher) throw new Error("Unsupported Vertex search model. Check /gcp-setup.");
    if (!query.trim()) throw new Error("A web search query is required.");
    const timeout = AbortSignal.timeout(90_000);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    const ids = await catalog(publisher, check, signal);
    if (!ids.includes(model)) throw new Error(`${model} not listed in ${location}. No fallback. Check /gcp-setup.`);
    const claude = publisher === "anthropic";
    const path = `/v1/projects/${project}/locations/${location}/publishers/${publisher}/models/${model}`;
    const data = await request(path + (claude ? ":rawPredict" : ":generateContent"), signal, check, {
      model, headers: claude ? target.claudeHeaders : target.geminiHeaders,
      body: searchBody(publisher, query.trim(), maxUses, target.billingLabels),
    });
    signal.throwIfAborted();
    check();
    return claude ? claudeResult(data) : geminiResult(data);
  }
  return { scope: `${project}/${location}`, location, catalog, run };
}
