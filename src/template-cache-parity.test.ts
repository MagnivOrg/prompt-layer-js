import { PromptLayer } from "@/index";
import { jsonResponse } from "@/test-helpers";
import { isLocallyRenderable, renderResponse } from "@/utils/template-cache";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

// The expected strings are what the PromptLayer API returns for the same
// template and input variables (Jinja2, which writes Python's str()).
const chat = (text: string, format = "jinja2") => ({
  type: "chat",
  messages: [
    { role: "system", template_format: format, content: [{ type: "text", text }] },
  ],
});

const SYSTEM = [
  "Flag: {{ flag }}",
  "Items: {{ items }}",
  "Object: {{ obj }}",
  "Nothing: {{ nothing }}",
  "Missing: {{ missing }}",
  "Text: {% raw %}{{ y }}{% endraw %}{# a comment #}",
  "{% if off %}hidden{% else %}shown{% endif %}",
  "",
].join("\n");

const VARIABLES = {
  flag: true,
  off: false,
  items: ["a", "b'c"],
  obj: { k: "v", n: 1 },
  nothing: null,
};

const RENDERED = [
  "Flag: True",
  "Items: ['a', \"b'c\"]",
  "Object: {'k': 'v', 'n': 1}",
  "Nothing: None",
  "Missing: ",
  "Text: {{ y }}",
  "shown",
].join("\n");

const unrenderedResponse = () => ({
  id: 1,
  prompt_name: "support",
  version: 3,
  prompt_template: chat(SYSTEM),
  llm_kwargs: { messages: [{ role: "system", content: SYSTEM }] },
});

describe("template cache output matches the API", () => {
  it("renders Jinja2 values as Python's str() does and drops one trailing newline", () => {
    const rendered = renderResponse(unrenderedResponse(), VARIABLES);

    const llmKwargs = rendered.llm_kwargs as { messages: Array<{ content: string }> };
    expect(llmKwargs.messages[0].content).toBe(RENDERED);
  });

  // Each expected string is the output of Python 3's repr([input]).
  it.each([
    ["C1 controls", "a\u0080b\u0085c\u009fd", "['a\\x80b\\x85c\\x9fd']"],
    ["a no-break space", "a\u00a0b c", "['a\\xa0b c']"],
    ["a soft hyphen", "a\u00adb", "['a\\xadb']"],
    ["a zero-width space", "a\u200bb", "['a\\u200bb']"],
    ["line and paragraph separators", "a\u2028b\u2029c", "['a\\u2028b\\u2029c']"],
    ["a byte order mark", "\ufeffa", "['\\ufeffa']"],
    ["a private-use code point", "a\ue000b", "['a\\ue000b']"],
    ["a lone surrogate", "a\ud800b", "['a\\ud800b']"],
    ["non-printable code points above U+FFFF", "a\udb40\udc01b\udbc0\udc00c", "['a\\U000e0001b\\U00100000c']"],
    ["printable non-ASCII", "é 日本 😀", "['é 日本 😀']"],
    ["a single quote", "it's\u200b", "[\"it's\\u200b\"]"],
    ["a double quote", "say \"hi\"\u00a0", "['say \"hi\"\\xa0']"],
    ["both quotes", "it's \"hi\"\u0085", "['it\\'s \"hi\"\\x85']"],
  ])("writes a list holding %s as Python's repr() does", (_, input, expected) => {
    const response = { ...unrenderedResponse(), llm_kwargs: { messages: [{ role: "system", content: "{{ items }}" }] } };

    const rendered = renderResponse(response, { items: [input] });

    const llmKwargs = rendered.llm_kwargs as { messages: Array<{ content: string }> };
    expect(llmKwargs.messages[0].content).toBe(expected);
  });

  it("returns prompt_template unrendered when it renders llm_kwargs, as the API does", () => {
    const rendered = renderResponse(unrenderedResponse(), VARIABLES);

    expect(rendered.prompt_template).toEqual(chat(SYSTEM));
  });

  it.each([
    ["has no llm_kwargs", { ...unrenderedResponse(), llm_kwargs: null }],
    [
      "mixes template formats",
      {
        ...unrenderedResponse(),
        prompt_template: {
          type: "chat",
          messages: [
            { role: "system", template_format: "jinja2", content: [{ type: "text", text: "{{ a }}" }] },
            { role: "user", template_format: "f-string", content: [{ type: "text", text: "{b}" }] },
          ],
        },
      },
    ],
  ])("does not render locally a template that %s", (_, response) => {
    expect(isLocallyRenderable(response)).toBe(false);
  });
});

describe("template cache with a response that has no llm_kwargs", () => {
  let fetchMock: Mock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches the rendered template from the API instead of caching it", async () => {
    const rendered = { ...unrenderedResponse(), llm_kwargs: { messages: [{ role: "system", content: RENDERED }] } };
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ...unrenderedResponse(), llm_kwargs: null }, 200))
      .mockResolvedValueOnce(jsonResponse(rendered, 200));
    const client = new PromptLayer({ apiKey: "test-api-key", cacheTtlSeconds: 60 });

    const template = await client.templates.get("support", { label: "prod", input_variables: VARIABLES });

    expect(template?.llm_kwargs).toEqual(rendered.llm_kwargs);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((body) => body.skip_input_variable_rendering ?? false)).toEqual([true, false]);
  });
});
