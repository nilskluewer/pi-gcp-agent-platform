import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { BorderedLoader, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { searchClient, type SearchTarget } from "./client.ts";
import { publisherOf, type SearchResult } from "./providers.ts";

type Chat = { provider: string; id: string } | undefined;
type Client = ReturnType<typeof searchClient>;
type Selection = { model: string; maxUses: number };
const limits = [1, 3, 5, 10];
const follow = "Follow active model";
const testQuery = "Search for RFC 9110 HTTP Semantics RFC Editor. What month and year was it published? Cite the RFC Editor.";
const changed = "Web search disabled or settings changed. Check /gcp-setup before retrying.";

function load(path: string): Record<string, Selection> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read ${path}. Check the JSON and file permissions.`);
  }
}

function save(path: string, scope: string, next?: Selection) {
  const settings = load(path);
  if (next) settings[scope] = next;
  else delete settings[scope];
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function resolveModel(selection: Selection, chat: Chat) {
  if (selection.model !== "follow") return selection.model;
  if (chat?.provider === "google-vertex" && publisherOf(chat.id) === "google") return chat.id;
  if (chat?.provider === "anthropic-vertex" && publisherOf(chat.id) === "anthropic") return chat.id;
  return undefined;
}

function formatResult(model: string, location: string, result: SearchResult) {
  const { answer, sources, ...usage } = result;
  const counts = [
    usage.searchRequests != null ? `${usage.searchRequests} search requests` : undefined,
    usage.searchQueries != null ? `${usage.searchQueries} search queries` : undefined,
    usage.inputTokens != null ? `${usage.inputTokens} input tokens` : undefined,
    usage.outputTokens != null ? `${usage.outputTokens} output tokens` : undefined,
  ].filter(Boolean);
  const header = [model, location, ...counts].join(" · ");
  const links = sources.map(({title, url}, i) => `[${i + 1}] ${title}: ${url}`);
  return {
    content: [{ type: "text" as const, text: `${header}\n\n${answer}\n\nSources:\n${links.join("\n")}` }],
    details: { model, location, sources, usage },
  };
}

async function withLoader<T>(ctx: ExtensionCommandContext, title: string, work: (signal?: AbortSignal) => Promise<T>) {
  if (ctx.mode !== "tui") return work();
  const result = await ctx.ui.custom<T | Error | undefined>((tui, theme, _keys, done) => {
    const loader = new BorderedLoader(tui, theme, title);
    loader.onAbort = () => done(undefined);
    work(loader.signal).then(
      value => { if (!loader.signal.aborted) done(value); },
      error => { if (!loader.signal.aborted) done(error instanceof Error ? error : new Error("Search failed.")); },
    );
    return loader;
  });
  if (result instanceof Error) throw result;
  return result;
}

export function nativeSearch(pi: ExtensionAPI, path: string) {
  let client: Client | undefined;
  let active: Chat;
  let installed = false;
  let current: Selection | undefined;

  function selection(target: Client) {
    const saved = load(path)[target.scope];
    if (typeof saved?.model !== "string" || !limits.includes(saved.maxUses)) return undefined;
    return saved.model === "follow" || publisherOf(saved.model) ? saved : undefined;
  }

  function check(target: Client, expected: Selection | undefined) {
    const saved = selection(target);
    if (client !== target || saved?.model !== expected?.model || saved?.maxUses !== expected?.maxUses) {
      throw new Error(changed);
    }
  }

  function register(target: Client | undefined, selected: Selection | undefined) {
    const model = selected && resolveModel(selected, active);
    const enabled = !!(target && selected && model);
    if (!enabled && !installed) return;
    installed = enabled;
    pi.registerTool({
      name: "gcp_web_search", label: "Vertex web search",
      description: enabled
        ? `Search the public web with ${model} on Vertex AI (${target.location}). Returns an answer and cited URLs. May incur charges. Never send secrets or private data.`
        : "Vertex web search is disabled.",
      exposure: enabled ? "direct" : "hidden",
      parameters: Type.Object({ query: Type.String({ minLength: 1, description: "A self-contained public search question" }) }),
      async execute(_id, args, signal, _update, ctx) {
        if (!enabled) throw new Error(changed);
        const guard = () => {
          check(target, selected);
          if (current !== selected || resolveModel(selected, active) !== model || resolveModel(selected, ctx.model) !== model) {
            throw new Error(changed);
          }
        };
        const result = await target.run(model, args.query, selected.maxUses, guard, signal);
        return formatResult(model, target.location, result);
      },
    });
  }

  function sync(target?: SearchTarget) {
    client = target && searchClient(target);
    current = undefined;
    try { current = client && selection(client); }
    catch (error) { console.warn("[pi-gcp-agent-platform] Web search disabled:", error); }
    register(client, current);
  }

  function onModel(model: Chat) {
    active = model;
    if (current?.model === "follow") register(client, current);
  }

  async function edit(ctx: ExtensionCommandContext, target: Client) {
    for (;;) {
      const saved = selection(target);
      const checkCurrent = () => check(target, saved);
      const model = saved && resolveModel(saved, ctx.model);
      const limit = `Claude search limit · ${saved?.maxUses ?? 3}`;
      const choices = ["Off", follow, "Select Gemini model", "Select Claude model"];
      if (saved && (saved.model === "follow" || publisherOf(saved.model) === "anthropic")) choices.push(limit);
      if (model) choices.push("Test search");
      const status = saved?.model === "follow" ? `${follow}: ${model ?? "inactive for this chat"}` : model ?? "Off";
      const choice = await ctx.ui.select(`Web search · ${target.scope}\n${status}`, [...choices, "Back"]);
      if (!choice || choice === "Back") return;
      checkCurrent();
      let next: Selection | undefined;
      if (choice === "Test search" && saved && model) {
        if (!await ctx.ui.confirm(`Test ${model} in ${target.scope}?`, `This can incur charges.\n${testQuery}`)) continue;
        const guard = () => {
          checkCurrent();
          if (resolveModel(saved, ctx.model) !== model) throw new Error(changed);
        };
        const result = await withLoader(ctx, `Testing ${model}…`, signal => target.run(model, testQuery, saved.maxUses, guard, signal));
        if (result) await ctx.ui.select(`Cited search result\n${formatResult(model, target.location, result).content[0].text}`, ["Back"]);
        continue;
      } else if (choice === limit && saved) {
        const count = await ctx.ui.select("Maximum searches per Claude request", limits.map(String));
        if (!count) continue;
        next = { ...saved, maxUses: Number(count) };
      } else if (choice !== "Off") {
        let id = "follow";
        if (choice !== follow) {
          const publisher = choice === "Select Gemini model" ? "google" : "anthropic";
          const ids = await withLoader(ctx, `Fetching search models in ${target.location}…`,
            signal => target.catalog(publisher, checkCurrent, signal, true));
          if (!ids) continue;
          if (!ids.length) throw new Error(`No search candidates listed in ${target.location}. No fallback.`);
          const selected = await ctx.ui.select("Choose a model. Listing does not verify search access or quota.", ids);
          if (!selected || !ids.includes(selected)) continue;
          id = selected;
        }
        if (id === saved?.model) continue;
        const name = id === "follow" ? "Follow the active Vertex Gemini or Claude model" : id;
        if (!await ctx.ui.confirm(`Enable web search for ${target.scope}?`,
          `${name}. Searches may incur charges without further prompts. Search queries can leave the selected inference region and reach third parties. No region or provider fallback.`)) continue;
        next = { model: id, maxUses: saved?.maxUses ?? 3 };
      }
      checkCurrent();
      save(path, target.scope, next);
      active = ctx.model;
      current = next;
      register(target, next);
    }
  }

  function row(ctx: ExtensionCommandContext) {
    const target = client;
    return {
      name: "Web search",
      value: current?.model === "follow" ? follow : current?.model ?? "Off",
      async edit(): Promise<undefined> {
        if (!target) { ctx.ui.notify("Set a Google Cloud project first.", "warning"); return; }
        try { await edit(ctx, target); }
        catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Search setup failed.", "error"); }
      },
    };
  }
  return { sync, onModel, row };
}
