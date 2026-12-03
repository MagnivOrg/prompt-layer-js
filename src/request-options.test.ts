import { PromptLayer } from "@/index";
import { jsonResponse } from "@/test-helpers";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const BLUEPRINT = {
  id: 1,
  prompt_name: "support",
  version: 2,
  prompt_template: {
    type: "chat",
    input_variables: [],
    messages: [
      { role: "user", template_format: "f-string", content: [{ type: "text", text: "Hi" }] },
    ],
  },
  metadata: {
    model: { provider: "openai", name: "gpt-4o", parameters: {}, api_type: "chat-completions" },
  },
  llm_kwargs: { model: "gpt-4o", messages: [{ role: "user", content: "Hi" }] },
  provider_base_url: null,
};

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 0,
  model: "gpt-4o",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hello" } }],
};

// Answers each PromptLayer API path the way the API does.
const promptLayerApi = () =>
  vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path.startsWith("/prompt-templates/")) return jsonResponse(BLUEPRINT, 200);
    if (path === "/track-request") {
      return jsonResponse({ success: true, request_id: 7, prompt_blueprint: BLUEPRINT }, 200);
    }
    if (path === "/library-track-metadata") return jsonResponse({ success: true }, 200);
    if (path === "/create-group") return jsonResponse({ success: true, id: 9 }, 200);
    if (path === "/log-request") return jsonResponse({ id: 11 }, 201);
    return jsonResponse({ message: `unexpected ${path}` }, 404);
  });

describe("client request options", () => {
  let globalFetch: Mock;

  beforeEach(() => {
    globalFetch = vi.fn();
    vi.stubGlobal("fetch", globalFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends every PromptLayer and provider call in run() and the managers through the given clients", async () => {
    const api = promptLayerApi();
    const providerFetch = vi.fn(async () => jsonResponse(COMPLETION, 200));
    const client = new PromptLayer({
      apiKey: "test-api-key",
      fetch: api as unknown as typeof fetch,
      providerOptions: { fetch: providerFetch, maxRetries: 0, apiKey: "sk-test" },
    });

    const result = await client.run({ promptName: "support" });
    await client.track.metadata({ request_id: 7, metadata: { team: "a" } });
    await client.group.create();
    await client.logRequest({
      provider: "openai",
      model: "gpt-4o",
      input: { type: "chat", messages: [] },
      output: { type: "chat", messages: [] },
      request_start_time: 0,
      request_end_time: 1,
    });

    expect(result?.request_id).toBe(7);
    expect(providerFetch).toHaveBeenCalledTimes(1);
    const paths = api.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).toEqual([
      "/prompt-templates/support",
      "/track-request",
      "/library-track-metadata",
      "/create-group",
      "/log-request",
    ]);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("does not retry a 5xx when maxRetries is 0", async () => {
    globalFetch.mockResolvedValue(jsonResponse({ message: "down" }, 503));
    const client = new PromptLayer({ apiKey: "test-api-key", maxRetries: 0 });

    await expect(client.templates.get("support", { label: "prod" })).rejects.toMatchObject({
      name: "PromptLayerRetryableHttpError",
      status: 503,
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it("aborts an API call that passes timeoutMs", async () => {
    // Never answers; settles only when the request's signal aborts.
    globalFetch.mockImplementation(
      (_input: unknown, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        })
    );
    const client = new PromptLayer({ apiKey: "test-api-key", timeoutMs: 20, maxRetries: 0 });

    await expect(client.templates.get("support", { label: "prod" })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });
});
