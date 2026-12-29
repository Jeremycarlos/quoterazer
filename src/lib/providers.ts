import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import {
  generateObject, JSONParseError, NoObjectGeneratedError, TypeValidationError, wrapLanguageModel,
  type LanguageModel, type Prompt,
} from "ai";
import { z } from "zod/v4";
import type { AuditRequest } from "../types/audit.ts";

type Override = AuditRequest["modelOverride"];
type Stage = "stage1" | "stage2";

const providers = {
  google: { key: "GOOGLE_GENERATIVE_AI_API_KEY", stage1: "gemini-2.5-flash", stage2: "gemini-2.5-flash" },
  openrouter: { key: "OPENROUTER_API_KEY", stage1: "google/gemini-2.5-flash", stage2: "deepseek/deepseek-chat-v3-0324" },
  openai: { key: "OPENAI_API_KEY", stage1: "gpt-4o-mini", stage2: "gpt-4o-mini" },
  deepseek: { key: "DEEPSEEK_API_KEY", stage1: "", stage2: "deepseek-chat" },
  dashscope: { key: "DASHSCOPE_API_KEY", stage1: "qwen3.5-plus", stage2: "qwen3.8-flash" },
  "openai-compatible": { key: "OPENAI_API_KEY", stage1: "gpt-4o-mini", stage2: "gpt-4o-mini" },
};
type Provider = keyof typeof providers;
const preference: Record<Stage, Provider[]> = {
  stage1: ["google", "openrouter", "dashscope", "openai"],
  stage2: ["deepseek", "openrouter", "google", "dashscope", "openai"],
};

export interface ResolvedModel {
  model: LanguageModel;
  provider: string;
  modelId: string;
  displayModel: string;
}

function settings(stage: Stage, override: Override) {
  const prefix = `QUOTERAZOR_${stage.toUpperCase()}_`;
  const configured = process.env[prefix + "PROVIDER"]?.trim();
  const selected = override?.[`${stage}Provider`] ?? (configured ||
    preference[stage].find(name => process.env[providers[name].key]?.trim()));
  if (!selected || !Object.hasOwn(providers, selected)) return;
  const provider = selected as Provider;
  const spec = providers[provider];
  const apiKey = process.env[spec.key]?.trim();
  const envModel = !configured || configured === provider ? process.env[prefix + "MODEL"]?.trim() : undefined;
  const modelId = override?.[`${stage}Model`] ?? (envModel || spec[stage]);
  if (!apiKey || !/^[a-zA-Z0-9][\w.:/-]{0,199}$/.test(modelId) ||
      modelId.includes("..") || (provider === "google" && modelId.includes("/"))) return;
  const baseURL = {
    google: process.env.GOOGLE_GENERATIVE_AI_BASE_URL?.trim() || undefined,
    openrouter: process.env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1",
    openai: process.env.OPENAI_BASE_URL?.trim() || undefined,
    deepseek: process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com",
    dashscope: process.env.DASHSCOPE_BASE_URL?.trim() || "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "openai-compatible": process.env.OPENAI_BASE_URL?.trim(),
  }[provider];
  if (provider === "openai-compatible" && !baseURL) return;
  if (baseURL) {
    try {
      const parsed = new URL(baseURL);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
    } catch {
      return;
    }
  }
  return { apiKey, baseURL, provider, modelId };
}

export function hasConfiguredModelKeys(override?: Override): boolean {
  return Boolean(settings("stage1", override) && settings("stage2", override));
}

function dashscopeFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  if (typeof init?.body === "string") {
    try {
      const payload = JSON.parse(init.body) as Record<string, unknown>;
      if (payload && typeof payload === "object" && !("enable_thinking" in payload)) {
        return globalThis.fetch(input, { ...init, body: JSON.stringify({ ...payload, enable_thinking: false }) });
      }
    } catch {
      // Leave non-JSON bodies untouched.
    }
  }
  return globalThis.fetch(input, init);
}

function resolve(stage: Stage, override: Override): ResolvedModel {
  const config = settings(stage, override);
  if (!config) throw new Error("未配置有效的审单模型或密钥");
  const { apiKey, baseURL, provider, modelId } = config;
  const model = provider === "google"
    ? createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) })(modelId)
    : wrapLanguageModel({
        model: createOpenAI({ apiKey, baseURL, ...(provider === "dashscope" ? { fetch: dashscopeFetch } : {}) }).chat(modelId),
        // Retain the SDK's Zod validation but use json_object on the wire.
        // Some gateways reject json_schema even with strict validation off.
        middleware: {
          transformParams: async ({ params }) => params.responseFormat?.type === "json"
            ? { ...params, responseFormat: { type: "json" } } : params,
        },
      });
  return { model, provider, modelId, displayModel: `${provider}/${modelId}` };
}

export const resolveStage1Model = (override?: Override) => resolve("stage1", override);
export const resolveStage2Model = (override?: Override) => resolve("stage2", override);

type GenerationOptions = Prompt & {
  model: LanguageModel;
  schema: z.ZodType;
  abortSignal: AbortSignal;
  maxRetries: number;
};
export type GenerateObjectImpl = (options: GenerationOptions) => Promise<{
  object: unknown;
  usage?: { inputTokens?: number; outputTokens?: number };
}>;

function isRecoverableValidationError(error: unknown) {
  const failure = NoObjectGeneratedError.isInstance(error) ? error.cause : error;
  const invalidJson = failure instanceof SyntaxError && /json/i.test(failure.message);
  if (!(invalidJson || failure instanceof z.ZodError ||
    JSONParseError.isInstance(failure) || TypeValidationError.isInstance(failure))) return false;

  // Refusals and gateway errors can surface as parse failures.
  const seen = new Set<unknown>();
  let cause: unknown = error;
  while (cause && typeof cause === "object" && !seen.has(cause)) {
    seen.add(cause);
    const issue = cause as {
      finishReason?: string; status?: number; statusCode?: number; response?: { status?: number }; cause?: unknown;
    };
    const { finishReason } = issue;
    if (finishReason === "content-filter" || finishReason === "content_filter" || finishReason === "refusal") return false;
    if (NoObjectGeneratedError.isInstance(cause) && !cause.text?.trim()) return false;
    const status = issue.statusCode ?? issue.status ?? issue.response?.status;
    if (status !== undefined && status >= 400) return false;
    cause = issue.cause;
  }
  return true;
}

export async function generateValidated<T>(
  model: ResolvedModel, schema: z.ZodType<T>, prompt: Prompt,
  generateObjectImpl?: GenerateObjectImpl, timeoutMs = 30_000, signal?: AbortSignal,
  { maxRetries = 1 }: { maxRetries?: 0 | 1 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const abortSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const options = { ...prompt, model: model.model, maxRetries: 0, abortSignal };
  let inputTokens = 0, outputTokens = 0;
  for (let retries = 0; retries <= maxRetries; retries++) {
    try {
      abortSignal.throwIfAborted();
      // Stage 1 contains coordinate tuples, which cannot be expressed in
      // Gemini's schema subset. Use JSON mode there and validate locally.
      const result = generateObjectImpl
        ? await generateObjectImpl({ ...options, schema })
        : await generateObject({
            ...options, schema,
            providerOptions: model.provider === "google" ? { google: { structuredOutputs: !prompt.messages } } : undefined,
          });
      abortSignal.throwIfAborted();
      inputTokens += result.usage?.inputTokens ?? 0;
      outputTokens += result.usage?.outputTokens ?? 0;
      const object = typeof result.object === "string" ? JSON.parse(result.object) : result.object;
      return { value: schema.parse(object), inputTokens, outputTokens, retries };
    } catch (error) {
      if (process.env.VERCEL || process.env.NODE_ENV === "production") {
        const err = error as {
          name?: string; message?: string; statusCode?: number; status?: number;
          cause?: { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } };
        };
        const deepCause = err?.cause?.cause ?? err?.cause;
        console.error("[QuoteRazor][LLM] generateValidated error", {
          model: model.displayModel,
          retries,
          aborted: abortSignal.aborted,
          status: err?.statusCode ?? err?.status,
          name: err?.name,
          causeCode: deepCause?.code ?? err?.cause?.code,
          causeName: err?.cause?.name,
          causeMessage: (deepCause?.message ?? err?.message)?.slice(0, 120),
        });
      }
      if (abortSignal.aborted || deadline - Date.now() < 8_000 || !isRecoverableValidationError(error)) break;
      if (NoObjectGeneratedError.isInstance(error)) {
        inputTokens += error.usage?.inputTokens ?? 0;
        outputTokens += error.usage?.outputTokens ?? 0;
      }
    }
  }
  // SDK errors can contain request headers, image bytes and model responses.
  throw new Error(abortSignal.aborted ? "模型请求超时或已取消" : "模型请求或输出校验失败");
}
