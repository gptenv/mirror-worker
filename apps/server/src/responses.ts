import "./zod-openapi-init.js";
import { z } from "zod";

const InputMessage = z.object({
  type: z.literal("message").optional(),
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.union([z.string(), z.array(z.union([
    // Input content parts have gained optional fields (for example
    // prompt_cache_breakpoint) in the official OpenAPI schema. Preserve the
    // fields we understand and tolerate the rest for client compatibility.
    z.object({ type: z.literal("input_text"), text: z.string(), annotations: z.array(z.unknown()).optional(), logprobs: z.array(z.unknown()).optional() }).passthrough(),
    z.object({ type: z.literal("output_text"), text: z.string(), annotations: z.array(z.unknown()).optional(), logprobs: z.array(z.unknown()).optional() }).passthrough(),
    // The official OutputMessageContent union also permits refusal items in
    // assistant history supplied back as Responses input.
    z.object({ type: z.literal("refusal"), refusal: z.string() }).passthrough(),
    z.object({ type: z.literal("input_image"), image_url: z.string().optional(), file_id: z.string().optional(), detail: z.enum(["auto", "low", "high", "original"]).optional() }).passthrough().refine(part => Boolean(part.image_url || part.file_id), "input_image requires image_url or file_id"),
    z.object({ type: z.literal("input_file"), file_data: z.string().optional(), file_url: z.string().optional(), file_id: z.string().optional(), filename: z.string().optional(), detail: z.enum(["auto", "low", "high"]).optional() }).passthrough().refine(part => Boolean(part.file_data || part.file_url || part.file_id), "input_file requires file_data, file_url, or file_id"),
  ])).min(1)]),
  id: z.string().optional(),
  status: z.enum(["in_progress", "completed", "incomplete"]).optional(),
  phase: z.enum(["commentary", "final_answer"]).nullable().optional(),
}).passthrough();

/** Deliberately explicit subset: never silently drop tools or state fields. */
export const ResponsesBody = z.object({
  model: z.string().default("auto"),
  input: z.union([z.string(), z.array(InputMessage).min(1)]),
  instructions: z.string().optional(),
  stream: z.boolean().default(true),
  store: z.boolean().default(true),
  metadata: z.record(z.string(), z.string()).optional(),
  // The official Responses API has added reasoning controls over time. Mirror
  // currently uses only `summary`; accept the remaining official controls so
  // newer clients can talk to the endpoint, while preserving the subset we
  // understand.
  reasoning: z.object({ summary: z.enum(["auto", "concise", "detailed"]).optional() }).passthrough().optional(),
  max_output_tokens: z.number().int().positive().optional(),
  // Official clients may send fields such as tool_choice, parallel_tool_calls,
  // include, prompt_cache_key, text, and client_metadata. The Responses adapter
  // does not implement these controls yet, but must accept them for API
  // compatibility instead of rejecting the whole request.
}).passthrough();
export type ResponsesRequest = z.infer<typeof ResponsesBody>;

export function responsesInputErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Invalid Responses input";
}

type ResponsesMessageInput = Extract<ResponsesRequest["input"], unknown[]>[number];
type ResponsesContentPartInput = Extract<ResponsesMessageInput["content"], unknown[]>[number];
type MappedContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" | "original" } }
  | { type: "file"; file: { file_data: string; filename?: string } };

function mapResponsesContent(content: Exclude<ResponsesMessageInput["content"], string>): MappedContentPart[] {
  const mapped: MappedContentPart[] = [];
  let accumulatedText: Extract<MappedContentPart, { type: "text" }> | undefined;
  for (const part of content) {
    let next: MappedContentPart;
    if (part.type === "input_text" || part.type === "output_text") {
      next = { type: "text", text: part.text };
    } else if (part.type === "refusal") {
      next = { type: "text", text: part.refusal };
    } else if (part.type === "input_image") {
      if (part.file_id) throw new Error("Responses input_image file_id is unsupported; provide image_url");
      next = { type: "image_url", image_url: { url: part.image_url!, ...(part.detail ? { detail: part.detail } : {}) } };
    } else {
      if (part.file_id) throw new Error("Responses input_file file_id is unsupported; provide file_data or file_url");
      const filename = part.filename ?? (part.file_url ? filenameFromUrl(part.file_url) : undefined);
      next = { type: "file", file: { file_data: part.file_data ?? part.file_url!, ...(filename ? { filename } : {}) } };
    }

    // The text-only Responses adapter concatenated adjacent text parts. Keep
    // doing that even when images/files are present; the shared chat adapter
    // otherwise inserts newlines between separate text parts.
    if (next.type === "text") {
      if (!accumulatedText) {
        accumulatedText = next;
        mapped.push(next);
      } else {
        accumulatedText.text += next.text;
      }
    } else {
      mapped.push(next);
    }
  }
  return mapped;
}

export function responsesToCompletion(body: ResponsesRequest) {
  if (Array.isArray(body.input)) {
    const lastIndex = body.input.length - 1;
    body.input.forEach((item, index) => {
      if (typeof item.content === "string") return;
      if (item.content.some(part => part.type === "input_image" || part.type === "input_file") &&
          (index !== lastIndex || item.role !== "user")) {
        throw new Error("Responses image and file inputs are supported only in the final user message");
      }
    });
  }
  const messages = typeof body.input === "string"
    ? [{ role: "user" as const, content: body.input }]
    : body.input.map(item => ({ role: item.role, content: typeof item.content === "string"
      ? item.content : mapResponsesContent(item.content as Exclude<ResponsesMessageInput["content"], string>) }));
  return { model: body.model, stream: body.stream, store: body.store, metadata: body.metadata,
    messages: [...(body.instructions === undefined ? [] : [{ role: "system" as const, content: body.instructions }]), ...messages] };
}

function filenameFromUrl(source: string): string | undefined {
  try {
    const segment = new URL(source).pathname.split("/").pop();
    return segment ? decodeURIComponent(segment) || undefined : undefined;
  } catch {
    return undefined;
  }
}

export function createResponseWriter(body: ResponsesRequest, emit: (event: Record<string, unknown>) => void) {
  const id = `resp_${crypto.randomUUID().replaceAll("-", "")}`;
  const itemId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  const created = Math.floor(Date.now() / 1000);
  let sequence = 0;
  let summaries: { id: string; type: string; summary: { type: string; text: string }[] }[] = [];
  const part = (text: string) => ({ type: "output_text", text, annotations: [], logprobs: [] });
  const item = (text: string, status: string) => ({ id: itemId, type: "message", role: "assistant", status, content: [part(text)] });
  const sanitizedBodyMetadata = body.metadata ? { ...body.metadata } : {};
  delete (sanitizedBodyMetadata as any).turnstile_token;
  delete (sanitizedBodyMetadata as any).mirror_turnstile_token;
  const response = (text: string, status: string, model = body.model, metadata = sanitizedBodyMetadata) => ({
    id, object: "response", created_at: created, status,
    ...(status === "completed" ? { completed_at: Math.floor(Date.now() / 1000) } : {}),
    error: null, incomplete_details: null,
    model, output: status === "in_progress" ? [] : [item(text, "completed"), ...summaries],
    instructions: body.instructions ?? null, metadata, usage: null, store: body.store,
    tools: [], tool_choice: "none", parallel_tool_calls: false,
    max_output_tokens: null, previous_response_id: null,
  });
  const event = (type: string, fields: Record<string, unknown>) => emit({ type, sequence_number: sequence++, ...fields });
  return {
    response,
    setSummaries(values: { text: string }[]) {
      summaries = values.map(value => ({ id: `rs_${crypto.randomUUID().replaceAll("-", "")}`, type: "reasoning", summary: [{ type: "summary_text", text: value.text }] }));
    },
    start() {
      event("response.created", { response: response("", "in_progress") });
      event("response.in_progress", { response: response("", "in_progress") });
      event("response.output_item.added", { output_index: 0, item: { ...item("", "in_progress"), content: [] } });
      event("response.content_part.added", { item_id: itemId, output_index: 0, content_index: 0, part: part("") });
    },
    delta(delta: string) { event("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta, logprobs: [] }); },
    complete(text: string, model: string, metadata: Record<string, string>) {
      event("response.output_text.done", { item_id: itemId, output_index: 0, content_index: 0, text, logprobs: [] });
      event("response.content_part.done", { item_id: itemId, output_index: 0, content_index: 0, part: part(text) });
      event("response.output_item.done", { output_index: 0, item: item(text, "completed") });
      summaries.forEach((summary, index) => {
        const fields = { item_id: summary.id, output_index: index + 1, summary_index: 0 };
        event("response.output_item.added", { output_index: index + 1, item: { ...summary, summary: [] } });
        event("response.reasoning_summary_part.added", { ...fields, part: { type: "summary_text", text: "" } });
        event("response.reasoning_summary_text.delta", { ...fields, delta: summary.summary[0].text });
        event("response.reasoning_summary_text.done", { ...fields, text: summary.summary[0].text });
        event("response.reasoning_summary_part.done", { ...fields, part: summary.summary[0] });
        event("response.output_item.done", { output_index: index + 1, item: summary });
      });
      event("response.completed", { response: response(text, "completed", model, metadata) });
    },
    fail(message: string, code: string) {
      event("response.failed", { response: { ...response("", "in_progress"), status: "failed", error: { message, code } } });
    },
  };
}
