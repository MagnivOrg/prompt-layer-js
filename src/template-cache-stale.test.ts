import { PromptLayer } from "@/index";
import { jsonResponse } from "@/test-helpers";
import { FAILED_REFRESH_RETRY_MS } from "@/utils/template-cache";
import { PromptLayerRetryableHttpError } from "@/utils/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEXT = "Hi {{ name }}";
const TEMPLATE = {
  id: 1,
  prompt_name: "support",
  version: 3,
  prompt_template: {
    type: "chat",
    input_variables: ["name"],
    messages: [
      { role: "system", template_format: "jinja2", content: [{ type: "text", text: TEXT }] },
    ],
  },
  llm_kwargs: { messages: [{ role: "system", content: TEXT }] },
};

const content = (template: unknown) =>
  (template as { llm_kwargs: { messages: Array<{ content: string }> } }).llm_kwargs.messages[0]
    .content;

describe("an expired cached template", () => {
  let now: number;

  beforeEach(() => {
    now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Answers each template fetch with the next response in `answers`.
  const clientAnswering = (...answers: Response[]) => {
    const api = vi.fn(async () => answers.shift()!);
    const client = new PromptLayer({
      apiKey: "test-api-key",
      cacheTtlSeconds: 60,
      maxRetries: 0,
      fetch: api as unknown as typeof fetch,
    });
    const get = (name: string) =>
      client.templates.get("support", { label: "prod", input_variables: { name } });
    return { api, get };
  };

  it("answers when a refetch fails with a 5xx", async () => {
    const { api, get } = clientAnswering(
      jsonResponse(TEMPLATE, 200),
      jsonResponse({ message: "down" }, 503)
    );

    await get("Ann");
    now += 61_000;

    expect(content(await get("Bo"))).toBe("Hi Bo");
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("answers without a refetch for a short time after a refetch fails", async () => {
    const { api, get } = clientAnswering(
      jsonResponse(TEMPLATE, 200),
      jsonResponse({ message: "down" }, 503),
      jsonResponse({ ...TEMPLATE, llm_kwargs: { messages: [{ role: "system", content: "Hey {{ name }}" }] } }, 200)
    );

    await get("Ann");
    now += 61_000;
    await get("Bo");
    now += FAILED_REFRESH_RETRY_MS - 1;

    // Within the hold: the expired copy answers, with no request.
    expect(content(await get("Cy"))).toBe("Hi Cy");
    expect(api).toHaveBeenCalledTimes(2);

    // After the hold: the next read refetches and gets the new version.
    now += 1;
    expect(content(await get("Di"))).toBe("Hey Di");
    expect(api).toHaveBeenCalledTimes(3);
  });

  it("is dropped when the API reports the template missing, so a later 5xx does not serve it", async () => {
    const { api, get } = clientAnswering(
      jsonResponse(TEMPLATE, 200),
      jsonResponse({ success: false, message: "Prompt template not found." }, 404),
      jsonResponse({ message: "down" }, 503)
    );

    await get("Ann");
    now += 61_000;

    await expect(get("Bo")).rejects.toMatchObject({ status: 404 });
    await expect(get("Cy")).rejects.toBeInstanceOf(PromptLayerRetryableHttpError);
    expect(api).toHaveBeenCalledTimes(3);
  });
});
