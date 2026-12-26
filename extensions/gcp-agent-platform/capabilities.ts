import { isLegacy } from "./model-policy.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantImages, ClassifierResult, ClassifierOptions, ImagesOptions } from "@earendil-works/pi-ai";
import { BorderedLoader, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { discover, endpoint, modelBaseUrl, requestError, type Access, type Entry, type Kind } from "./catalog.ts";
import { decisionRequest, imageRequest, rates, readDecisions, readImages } from "./google-models.ts";

type Selection = Partial<Record<Kind, string>>;
type Settings = Record<string, Selection>;
const kinds: Kind[] = ["image", "classifier"];
const names = { image: "Image generation", classifier: "Decision models" };
const message = (e: unknown) => e instanceof Error ? e.message : "Google request failed.";

function load(path: string): Settings {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid settings");
    return data;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read ${path}. Check the JSON and file permissions.`);
  }
}

function save(path: string, settings: Settings) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

const scopeOf = (access: Access) => access.kind === "vertex" ? `${access.project}/${access.location}` : "developer";
const labelOf = (access: Access) => access.kind === "vertex" ? `Google Cloud (${access.location})` : "Developer API (no region pin)";

/** Each instance owns only its own provider IDs, tool and settings. Reconfigure on project/location changes. */
export function capabilities(pi: ExtensionAPI, backend: Access["kind"], path: string) {
  const prefix = backend === "vertex" ? "vertex" : "gemini";
  const imageProvider = `google-${prefix}-images`;
  const decisionProvider = `google-${prefix}-decisions`;
  let current: Access | undefined;
  const installed = new Set<string>();
  const catalogs = new Map<Kind, { scope: string; entries: Entry[]; expires: number }>();

  async function catalog(access: Access, kind: Kind, refresh: boolean, signal?: AbortSignal) {
    const scope = scopeOf(access);
    const cached = catalogs.get(kind);
    if (!refresh && cached?.scope === scope && cached.expires > Date.now()) return cached.entries;
    catalogs.delete(kind);
    const entries = await discover(access, kind, signal);
    catalogs.set(kind, { scope, entries, expires: Date.now() + 15 * 60_000 });
    return entries;
  }

  async function request(access: Access, entry: Entry, model: { id: string; baseUrl: string }, body: unknown, options?: ImagesOptions | ClassifierOptions) {
    const scope = scopeOf(access);
    // Pi dispatches old model handles through the currently registered provider.
    const check = () => {
      options?.signal?.throwIfAborted();
      if (current !== access || model.id !== entry.id || model.baseUrl !== modelBaseUrl(access, entry) ||
          load(path)[scope]?.[entry.kind] !== model.id) {
        throw new Error("Model disabled or settings changed. Check setup before retrying.");
      }
    };
    check();
    const entries = await catalog(access, entry.kind, false, options?.signal);
    check();
    if (!entries.some(m => m.id === model.id)) throw new Error(`${model.id} not listed for ${labelOf(access)}. No fallback.`);
    const headers = await access.headers();
    check(); // Changes while awaiting catalog or OAuth must invalidate stale calls.
    const response = await (options?.fetch ?? fetch)(endpoint(access, entry), {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "Accept-Encoding": "identity" },
      body: JSON.stringify(body), signal: options?.signal, redirect: "error",
    });
    if (!response.ok) {
      if (response.status === 404) catalogs.delete(entry.kind);
      throw requestError(response.status, labelOf(access));
    }
    try { return await response.json(); }
    catch { throw new Error("Google returned an unreadable model response."); }
  }

  function imageTool(access: Access, id: string, enabled: boolean) {
    pi.registerTool({
      name: `${prefix}_generate_image`, label: "Generate image",
      description: `Generate an image via ${labelOf(access)} (${id}). May incur costs. Returns the image and a temporary file path.`,
      namespace: { name: `${prefix}_images`, description: `Generate images with ${labelOf(access)}` },
      exposure: enabled ? "deferred" : "hidden",
      parameters: Type.Object({
        prompt: Type.String({ minLength: 1 }),
        aspectRatio: Type.Optional(Type.String({ description: "For example 16:9" })),
        size: Type.Optional(Type.String({ description: "Model-dependent resolution, e.g. 1K or 2K" })),
      }),
      async execute(_, args, signal, _update, ctx) {
        if (!enabled || current !== access) throw new Error("Image generation is disabled or settings changed.");
        const model = ctx.modelRegistry.getModelOfType("image", imageProvider, id);
        if (!model) throw new Error("Selected image model not registered.");
        const result = await ctx.modelRegistry.generateImages(model, { input: [{ type: "text", text: args.prompt }] },
          { signal, size: args.size, aspectRatio: args.aspectRatio });
        if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "Image generation failed.");
        const paths: string[] = [];
        for (const block of result.output) {
          if (block.type !== "image") continue;
          const ext = block.mimeType === "image/jpeg" ? "jpg" : block.mimeType === "image/webp" ? "webp" : "png";
          const file = join(tmpdir(), `pi-${prefix}-${randomUUID()}.${ext}`);
          writeFileSync(file, Buffer.from(block.data, "base64"), { mode: 0o600, flag: "wx" });
          paths.push(file);
        }
        return { content: [{ type: "text", text: paths.join("\n") }, ...result.output], usage: result.usage, details: { paths, model: id } };
      },
    });
  }

  function sync(access?: Access, credentialsReady = true) {
    const previous = current;
    current = access;
    const selection = access && credentialsReady ? load(path)[scopeOf(access)] : undefined;
    for (const kind of kinds) {
      const provider = kind === "image" ? imageProvider : decisionProvider;
      const id = selection?.[kind];
      if (!access || typeof id !== "string" || !/^gemini-[a-z0-9][a-z0-9._-]*$/.test(id)) {
        if (installed.delete(provider)) {
          pi.unregisterProvider(provider);
          if (kind === "image" && previous) imageTool(previous, "off", false);
        }
        continue;
      }
      const listed = catalogs.get(kind);
      const metadata = listed?.scope === scopeOf(access) ? listed.entries.find(m => m.id === id) : undefined;
      const entry: Entry = metadata ?? { id, kind, name: id };
      const price = rates(access, id);
      const base = {
        id, name: `${id} · ${labelOf(access)}`, baseUrl: modelBaseUrl(access, entry),
        input: ["text", "image"] as ("text" | "image")[],
        cost: { input: price.input, output: price.image, cacheRead: 0, cacheWrite: 0 },
      };
      // Authentication is resolved at execution, not persisted in the Pi model catalog.
      const apiKey = "<provider-managed>";
      if (kind === "image") {
        const api = `${prefix}-gemini-images`;
        pi.registerProvider(provider, {
          apiKey, models: [{ ...base, type: "image", api, output: ["text", "image"] }],
          images: { [api]: { async generateImages(model, context, options) {
            const result: AssistantImages = { api, provider, model: id, stopReason: "stop", timestamp: Date.now(), output: [] };
            try {
              const data = await request(access, entry, model, imageRequest(context, options), options);
              readImages(access, data, result);
            } catch (error) {
              result.stopReason = options?.signal?.aborted ? "aborted" : "error";
              result.errorMessage = message(error);
            }
            return result;
          } } },
        });
        imageTool(access, id, true);
      } else {
        const api = `${prefix}-gemini-decisions`;
        pi.registerProvider(provider, {
          apiKey, models: [{ ...base, type: "classifier", api, contextWindow: entry.contextWindow ?? 262144 }],
          classifiers: { [api]: { async classify(model, context, options) {
            const result: ClassifierResult = { api, provider, model: id, stopReason: "stop", timestamp: Date.now(), answers: {} };
            try {
              const data = await request(access, entry, model, decisionRequest(entry, context), options);
              readDecisions(access, context, data, result);
            } catch (error) {
              result.stopReason = options?.signal?.aborted ? "aborted" : "error";
              result.errorMessage = message(error);
            }
            return result;
          } } },
        });
      }
      installed.add(provider);
    }
  }

  function codemodeStatus() {
    return pi.getActiveTools().includes("codemode") ? "Codemode: Active" : "Codemode: Off";
  }

  async function fetchChoices(ctx: ExtensionCommandContext, access: Access, kind: Kind) {
    if (ctx.mode !== "tui") return catalog(access, kind, true);
    const models = kind === "image" ? "image models" : "Decision models";
    const result = await ctx.ui.custom<Entry[] | Error | undefined>((tui, theme, _keys, done) => {
      const loader = new BorderedLoader(tui, theme, `Fetching available ${models} for ${labelOf(access)}…`);
      loader.onAbort = () => done(undefined);
      catalog(access, kind, true, loader.signal).then(
        entries => { if (!loader.signal.aborted) done(entries); },
        error => { if (!loader.signal.aborted) done(new Error(message(error))); },
      );
      return loader;
    });
    if (result instanceof Error) throw result;
    return result;
  }

  function rows(ctx: ExtensionCommandContext, credentialsReady = () => true) {
    const access = current;
    const selection = access ? load(path)[scopeOf(access)] : undefined;
    return kinds.map(kind => ({
      name: names[kind], value: selection?.[kind] ?? "Off",
      edit: async (): Promise<undefined> => {
        if (!access) {
          ctx.ui.notify(backend === "vertex" ? "Set a project first." : "Configure a Gemini Developer API key first.", "warning");
          return;
        }
        try {
          const scope = scopeOf(access);
          const selected = load(path)[scope]?.[kind];
          if (selected) {
            const action = await ctx.ui.select(`${names[kind]} — ${labelOf(access)}`, ["Off", "Change model"]);
            if (!action || access !== current) return;
            if (action === "Off") {
              const settings = load(path);
              if (settings[scope]) delete settings[scope][kind];
              save(path, settings);
              sync(access, credentialsReady());
              return;
            }
          }
          if (kind === "classifier" && !selected && !pi.getActiveTools().includes("codemode")) {
            ctx.ui.notify("Codemode is off. You can enable a Decision model, but scripts need Pi started with pi --tools +codemode.", "warning");
          }
          const entries = (await fetchChoices(ctx, access, kind))?.filter(entry => !isLegacy(entry.id));
          if (!entries || access !== current) return;
          if (!entries.length) {
            ctx.ui.notify(`No ${names[kind].toLowerCase()} available in ${labelOf(access)}. No fallback.`, "warning");
            return;
          }
          const labels = entries.map(m => (m.name === m.id ? m.id : `${m.name} · ${m.id}`) +
            (rates(access, m.id).known ? "" : " · price unknown"));
          const target = access.kind === "vertex" ? `${access.location} only · other regions excluded` : labelOf(access);
          const title = `${names[kind]} — ${target} · select to enable (may incur costs)`;
          const choice = await ctx.ui.select(title, labels);
          const next = choice && entries[labels.indexOf(choice)];
          if (!next || access !== current || !credentialsReady()) return;
          const settings = load(path);
          if (settings[scope]?.[kind] !== selected) throw new Error("Selection changed in another session. Reopen this setting.");
          settings[scope] = { ...settings[scope], [kind]: next.id };
          save(path, settings);
          sync(access);
        } catch (e) { ctx.ui.notify(`${labelOf(access)}: ${message(e)}`, "error"); }
      },
    }));
  }
  return { sync, rows, codemodeStatus };
}
