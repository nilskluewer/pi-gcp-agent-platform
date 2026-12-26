// Shared with @nilskluewer/pi-gemini-developer-api. Keep backend authentication separate.
import type { AssistantImages, ClassifierContext, ClassifierResult, ImagesContext, ImagesOptions, Usage } from "@earendil-works/pi-ai";

import type { Access, Entry } from "./catalog.ts";

// Standard price estimates only, never used for discovery or permissions.
// https://cloud.google.com/model-garden/pricing · https://aistudio.google.com/docs/pricing
const prices: Record<string, [number, number, number]> = {
  "gemini-nano-banana-3": [1.5, 7.5, 30],
  "gemini-nano-banana-2.1": [1.5, 7.5, 30],
  "gemini-3.1-flash-image": [0.5, 3, 60],
  "gemini-3.1-flash-lite-image": [0.25, 1.5, 30],
  "gemini-3-pro-image": [2, 12, 120],
  "gemini-decision-1": [0.1, 0, 0],
  "gemini-decision-2": [0.1, 0, 0],
};

export function rates(access: Access, id: string) {
  const scale = access.kind === "vertex" && access.location !== "global" ? 1.1 : 1;
  const [input, text, image] = prices[id] ?? [0, 0, 0];
  return { input: input * scale, text: text * scale, image: image * scale, known: !!prices[id] };
}

function usage(input: number, output: number, inputRate: number, outputCost: number): Usage {
  const cost = { input: input * inputRate / 1e6, output: outputCost / 1e6, cacheRead: 0, cacheWrite: 0 };
  return { input, output, totalTokens: input + output, cacheRead: 0, cacheWrite: 0,
    cost: { ...cost, total: cost.input + cost.output } };
}

export function imageRequest(context: ImagesContext, options?: ImagesOptions) {
  // Retain old inline directives; native Pi options take precedence.
  let aspectRatio: string | undefined;
  let size: string | undefined;
  const parts = context.input.map(block => {
    if (block.type === "image") return { inlineData: { data: block.data, mimeType: block.mimeType } };
    const text = block.text.replace(/@(aspect|size)=(\S+)/g, (_, field, value) => {
      if (field === "aspect") aspectRatio = value;
      else size = value;
      return "";
    });
    return { text: text.trim() };
  });
  const imageSize = options?.size ?? size ?? "1K";
  // Google validates model-specific sizes; never silently substitute another resolution.
  return { contents: [{ role: "user", parts }], generationConfig: {
    responseModalities: ["TEXT", "IMAGE"], imageConfig: { imageSize, aspectRatio: options?.aspectRatio ?? aspectRatio },
  } };
}

type ImageReply = {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean; inlineData?: { data: string; mimeType: string } }[] } }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number;
    candidatesTokensDetails?: { modality: string; tokenCount: number }[] };
};

export function readImages(access: Access, data: ImageReply, result: AssistantImages) {
  const spec = rates(access, result.model);
  const u = data.usageMetadata;
  const images = u?.candidatesTokensDetails?.reduce((sum, d) => sum + (d.modality === "IMAGE" ? d.tokenCount : 0), 0);
  // Pi requires a numeric cost with usage. Don't price an unknown image token count as text.
  if (u && images && images > 0) {
    const text = Math.max(0, (u.candidatesTokenCount ?? 0) - images) + (u.thoughtsTokenCount ?? 0);
    result.usage = usage(u.promptTokenCount ?? 0, images + text, spec.input, images * spec.image + text * spec.text);
    result.usage.imageOutput = images;
  }
  for (const part of data.candidates?.[0]?.content?.parts ?? []) {
    if (part.thought) continue;
    if (part.inlineData?.data) result.output.push({ type: "image", data: part.inlineData.data, mimeType: part.inlineData.mimeType ?? "image/png" });
    else if (part.text) result.output.push({ type: "text", text: part.text });
  }
  if (!result.output.some(b => b.type === "image")) throw new Error("Google returned no image. Check the prompt and safety settings.");
}

export function decisionRequest(entry: Entry, context: ClassifierContext) {
  const entries = Object.entries(context.questions);
  if (!entries.length || entries.length > 1000) throw new Error("The Decisions API requires 1–1,000 questions.");
  for (const [id, q] of entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error(`Invalid Decision question ID "${id}". Use 1 to 64 letters, digits, underscores or hyphens.`);
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      if (keys.length < 2 || keys.length > 255) throw new Error(`Question ${id} requires 2 to 255 choices.`);
      if (keys.some(key => !key || [...key].length > 128 || key.trim() !== key || /[\p{Cc}\p{Zl}\p{Zp}]|[^\S ]/u.test(key))) {
        throw new Error(`Question ${id} has an invalid choice key. Use 1 to 128 characters without control characters or surrounding spaces.`);
      }
    }
    if (q.type === "score" && (q.criteria.length < 2 || q.criteria.length > 255 || q.criteria.some(s => !s.trim()))) {
      throw new Error(`Question ${id} requires 2 to 255 non-empty score levels.`);
    }
  }
  const questions = Object.fromEntries(entries.map(([id, q]) => [id, q.type === "bool" ? {
    type: "noul", instructions: q.instructions,
    criteria: { true_description: q.criteria.true, false_description: q.criteria.false },
  } : q]));
  const input = [
    { type: "text", text: JSON.stringify(context.state) },
    ...(context.images ?? []).map(b => ({ type: "image", data: b.data, mime_type: b.mimeType })),
  ];
  return { model: entry.id, input, questions };
}

type DecisionReply = {
  answers?: Record<string, { type: string; noul: number; score: number; confidence: number; choice: string; probabilities: Record<string, number> }>;
  usage?: { total_input_tokens: number };
};

export function readDecisions(access: Access, context: ClassifierContext, data: DecisionReply, result: ClassifierResult) {
  if (data.usage) result.usage = usage(data.usage.total_input_tokens, 0, rates(access, result.model).input, 0);
  const probability = (x: number) => Number.isFinite(x) && x >= 0 && x <= 1;
  const answers: ClassifierResult["answers"] = Object.create(null);
  for (const [id, q] of Object.entries(context.questions)) {
    const a = data.answers?.[id];
    if (q.type === "bool" && a?.type === "noul" && probability(a.noul)) {
      answers[id] = { type: "bool", probability: a.noul };
    } else if (q.type === "choice" && a?.type === "choice" && Object.hasOwn(q.criteria, a.choice) &&
      probability(a.confidence) && Object.keys(q.criteria).every(k => probability(a.probabilities?.[k]))) {
      answers[id] = { type: "choice", choice: a.choice, probabilities: a.probabilities, confidence: a.confidence };
    } else if (q.type === "score" && a?.type === "score" && probability(a.confidence) &&
      Number.isFinite(a.score) && a.score >= 0 && a.score <= q.criteria.length - 1) {
      answers[id] = { type: "score", score: a.score, confidence: a.confidence };
    } else throw new Error(`Missing or invalid decision answer for ${id}.`);
  }
  result.answers = answers;
}
