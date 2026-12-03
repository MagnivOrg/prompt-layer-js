import {
  GetPromptTemplateParams,
  GetPromptTemplateResponse,
  ListPromptTemplatesResponse,
  LogRequest,
  Pagination,
  PublishPromptTemplate,
  PublishPromptTemplateResponse,
  RequestLog,
  RunWorkflowRequestParams,
  TrackGroup,
  TrackMetadata,
  TrackPrompt,
  TrackRequest,
  TrackScore,
  WorkflowResponse,
} from "@/types";
import type { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import type TypeAnthropic from "@anthropic-ai/sdk";
import type { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { Centrifuge } from "centrifuge";
import { createRequire } from "node:module";
import type TypeOpenAI from "openai";
import pRetry, { AbortError } from "p-retry";
import { isConnectionResetError } from "./errors";
import { requireProviderSDK } from "./require-provider-sdk";
import {
  MAP_PROVIDER_TO_FUNCTION_NAME,
  cleaned_result,
  STREAMING_PROVIDERS_WITH_USAGE,
} from "./streaming";

// SDK version - injected at build time from package.json
declare const __SDK_VERSION__: string;
export const SDK_VERSION = __SDK_VERSION__;

const requireOpenAI = (() => {
  if (typeof __filename !== "undefined") {
    return createRequire(__filename);
  }
  // @ts-expect-error The ESM build preserves import.meta; the guarded CJS
  // build never evaluates this branch.
  return createRequire(import.meta.url);
})();

// Get Node.js version (major.minor format)
const getNodeVersion = (): string => {
  if (typeof process !== "undefined" && process.versions?.node) {
    const parts = process.versions.node.split(".");
    return `${parts[0]}.${parts[1]}`;
  }
  return "unknown";
};

const _NODE_VERSION = getNodeVersion();
const _PROMPTLAYER_USER_AGENT = `promptlayer-js/${SDK_VERSION} (node ${_NODE_VERSION})`;

/**
 * Returns common headers to be included in all PromptLayer API requests.
 * Includes the SDK version and user agent for tracking and debugging purposes.
 */
export const getCommonHeaders = (): Record<string, string> => ({
  "User-Agent": _PROMPTLAYER_USER_AGENT,
  "X-SDK-Version": SDK_VERSION,
});

export const SET_WORKFLOW_COMPLETE_MESSAGE = "SET_WORKFLOW_COMPLETE";

export enum FinalOutputCode {
  OK = "OK",
  EXCEEDS_SIZE_LIMIT = "EXCEEDS_SIZE_LIMIT",
}

export class PromptLayerRetryableHttpError extends Error {
  status: number;
  statusText: string;

  constructor(status: number, statusText: string) {
    super(`Server error: ${status} ${statusText}`);
    this.name = "PromptLayerRetryableHttpError";
    this.status = status;
    this.statusText = statusText;
  }
}

async function getFinalOutput(
  baseURL: string,
  executionId: number,
  returnAllOutputs: boolean,
  headers: Record<string, string>
): Promise<any> {
  const response = await fetchWithRetry(
    `${baseURL}/workflow-version-execution-results?workflow_version_execution_id=${executionId}&return_all_outputs=${returnAllOutputs}`,
    { headers, ...getCommonHeaders() }
  );
  if (!response.ok) {
    throw new Error("Failed to fetch final output");
  }
  return response.json();
}

function makeMessageListener(
  baseURL: string,
  resultsPromise: { resolve: (data: any) => void; reject: (err: any) => void },
  executionId: number,
  returnAllOutputs: boolean,
  headers: Record<string, string>
) {
  return async function (message: any) {
    if (message.name !== SET_WORKFLOW_COMPLETE_MESSAGE) return;

    try {
      const data = JSON.parse(message.data);
      const resultCode = data.result_code;
      let results;

      if (resultCode === FinalOutputCode.OK || resultCode == null) {
        results = data.final_output;
      } else if (resultCode === FinalOutputCode.EXCEEDS_SIZE_LIMIT) {
        results = await getFinalOutput(
          baseURL,
          executionId,
          returnAllOutputs,
          headers
        );
        resultsPromise.resolve(results);
      } else {
        throw new Error(`Unsupported final output code: ${resultCode}`);
      }

      resultsPromise.resolve(results);
    } catch (err) {
      resultsPromise.reject(err);
    }
  };
}

interface WaitForWorkflowCompletionParams {
  token: string;
  channelName: string;
  executionId: number;
  returnAllOutputs: boolean;
  headers: Record<string, string>;
  timeout: number;
  baseURL: string;
}

const MAX_CONNECTION_RETRIES = 2;
const DEFAULT_MAX_RETRIES = 3;

/**
 * Client options for the SDK's calls to the PromptLayer API.
 * Each one is optional; the defaults keep the SDK's usual behavior.
 */
export interface RequestOptions {
  /** The fetch used for PromptLayer API calls. Default: the global fetch. */
  fetch?: typeof fetch;
  /** Deadline in milliseconds for each attempt of an API call. Default: none. */
  timeoutMs?: number;
  /**
   * Retries after a 5xx or 429 response. A connection reset retries at most
   * this many times too. Default: 3. Set 0 to turn retries off.
   */
  maxRetries?: number;
}

/**
 * Issues a fetch, retrying up to `retries` times (at most twice) on a
 * transport-level connection reset before a response is received. Retries
 * are immediate on a fresh connection; any error that arrives after a
 * response/status is re-thrown unchanged.
 */
const fetchWithConnectRetry = async (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  fetchImpl: typeof fetch,
  retries: number
): Promise<Response> => {
  let lastError: unknown;
  for (let attempt = 0; attempt <= Math.min(retries, MAX_CONNECTION_RETRIES); attempt++) {
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      if (!isConnectionResetError(error)) {
        throw error;
      }
      lastError = error;
    }
  }
  throw new AbortError(lastError as Error);
};

/**
 * Wrapper around fetch that retries on 5xx server errors with exponential backoff.
 * Uses p-retry for industry-standard retry logic with exponential backoff.
 *
 * Connection-reset failures that happen before a response is received are
 * retried up to twice immediately via {@link fetchWithConnectRetry},
 * independent of the 5xx/429 backoff logic below.
 *
 * @param input - The URL or Request object to fetch
 * @param init - The request initialization options
 * @param options - The client's fetch, deadline and retry count
 * @returns Promise<Response> - The fetch response
 */
export const fetchWithRetry = async (
  input: RequestInfo | URL,
  init?: RequestInit,
  options: RequestOptions = {}
): Promise<Response> => {
  // Read the global at call time, so a fetch stubbed after import is used.
  const fetchImpl = options.fetch ?? fetch;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const attemptInit = (): RequestInit | undefined => {
    if (!options.timeoutMs) return init;
    const deadline = AbortSignal.timeout(options.timeoutMs);
    return {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    };
  };
  return pRetry(
    async () => {
      const response = await fetchWithConnectRetry(input, attemptInit(), fetchImpl, maxRetries);

      if ((response.status >= 500 && response.status < 600) || (response.status === 429)) {
        throw new PromptLayerRetryableHttpError(
          response.status,
          response.statusText
        );
      }

      return response;
    },
    {
      retries: maxRetries, // Default 3 retries (4 total attempts)
      factor: 2, // Exponential backoff factor
      minTimeout: 2000, // First retry after 2 seconds
      maxTimeout: 15000, // Cap at 15 seconds (gives us ~2s, ~4s, ~8s progression with randomization)
      randomize: true, // Add jitter to avoid thundering herd
      onFailedAttempt: (error) => {
        console.info(
          `PromptLayer API request attempt ${error.attemptNumber} failed. ${error.retriesLeft} retries left.`
        );
      },
    }
  );
};

const promptlayerApiHandler = async <Item>(
  apiKey: string,
  baseURL: string,
  body: TrackRequest & {
    request_response: AsyncIterable<Item> | any;
  },
  throwOnError: boolean = true
) => {
  const isGenerator = body.request_response[Symbol.asyncIterator] !== undefined;
  if (isGenerator) {
    return proxyGenerator(
      apiKey,
      baseURL,
      body.request_response,
      body,
      throwOnError
    );
  }
  return await promptLayerApiRequest(apiKey, baseURL, body, throwOnError);
};

const promptLayerApiRequest = async (
  apiKey: string,
  baseURL: string,
  body: TrackRequest,
  throwOnError: boolean = true
) => {
  try {
    const response = await fetchWithRetry(`${baseURL}/track-request`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to log request";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While logging your request, PromptLayer experienced the following error:"
        );
      }
    }
    if (data && body.return_pl_id) {
      return [body.request_response, data.request_id];
    }
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While logging your request PromptLayer had the following error: ${e}`
    );
  }
  return body.request_response;
};

const promptLayerTrackMetadata = async (
  apiKey: string,
  baseURL: string,
  body: TrackMetadata,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  try {
    const response = await fetchWithRetry(`${baseURL}/library-track-metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify({
        ...body,
        api_key: apiKey,
      }),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to track metadata";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While logging metadata to your request, PromptLayer experienced the following error"
        );
        return false;
      }
    }
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While logging metadata to your request, PromptLayer experienced the following error: ${e}`
    );
    return false;
  }
  return true;
};

const promptLayerTrackScore = async (
  apiKey: string,
  baseURL: string,
  body: TrackScore,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  try {
    const response = await fetchWithRetry(`${baseURL}/library-track-score`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify({
        ...body,
        api_key: apiKey,
      }),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to track score";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While scoring your request, PromptLayer experienced the following error"
        );
        return false;
      }
    }
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While scoring your request, PromptLayer experienced the following error: ${e}`
    );
    return false;
  }
  return true;
};

const promptLayerTrackPrompt = async (
  apiKey: string,
  baseURL: string,
  body: TrackPrompt,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  try {
    const response = await fetchWithRetry(`${baseURL}/library-track-prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify({
        ...body,
        api_key: apiKey,
      }),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to track prompt";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While associating your request with a prompt template, PromptLayer experienced the following error"
        );
        return false;
      }
    }
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While associating your request with a prompt template, PromptLayer experienced the following error: ${e}`
    );
    return false;
  }
  return true;
};

const promptLayerTrackGroup = async (
  apiKey: string,
  baseURL: string,
  body: TrackGroup,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  try {
    const response = await fetchWithRetry(`${baseURL}/track-group`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify({
        ...body,
        api_key: apiKey,
      }),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to track group";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While associating your request with a group, PromptLayer experienced the following error"
        );
        return false;
      }
    }
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While associating your request with a group, PromptLayer experienced the following error: ${e}`
    );
    return false;
  }
  return true;
};

const promptLayerCreateGroup = async (
  apiKey: string,
  baseURL: string,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<number | boolean> => {
  try {
    const response = await fetchWithRetry(`${baseURL}/create-group`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify({
        api_key: apiKey,
      }),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to create group";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While creating a group PromptLayer had the following error"
        );
        return false;
      }
    }
    return data.id;
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While creating a group PromptLayer had the following error: ${e}`
    );
    return false;
  }
};

const getPromptTemplate = async (
  apiKey: string,
  baseURL: string,
  promptName: string,
  params?: Partial<GetPromptTemplateParams>,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<GetPromptTemplateResponse | null> => {
  try {
    const url = new URL(`${baseURL}/prompt-templates/${promptName}`);
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-KEY": apiKey,
        ...getCommonHeaders(),
      },
      body: JSON.stringify(params),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to fetch prompt template";
      if (throwOnError) {
        // The status lets the template cache tell a missing template (404)
        // from other failures.
        throw Object.assign(new Error(errorMessage), { status: response.status });
      } else {
        console.warn(
          `WARNING: While fetching a prompt template PromptLayer had the following error: ${errorMessage}`
        );
        return null;
      }
    }
    if (data.warning) {
      console.warn(
        `WARNING: While fetching your prompt PromptLayer had the following error: ${data.warning}`
      );
    }
    return data as GetPromptTemplateResponse;
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While fetching a prompt template PromptLayer had the following error: ${e}`
    );
    return null;
  }
};

const publishPromptTemplate = async (
  apiKey: string,
  baseURL: string,
  body: PublishPromptTemplate,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<PublishPromptTemplateResponse> => {
  const response = await fetchWithRetry(`${baseURL}/rest/prompt-templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": apiKey, ...getCommonHeaders() },
    body: JSON.stringify({
      prompt_template: { ...body },
      prompt_version: { ...body },
      release_labels: body.release_labels ? body.release_labels : undefined,
    }),
  }, requestOptions);
  const data = await response.json();
  if (response.status !== 200 && response.status !== 201) {
    const errorMessage =
      data.message || data.error || "Failed to publish prompt template";
    if (throwOnError) {
      throw new Error(errorMessage);
    } else {
      warnOnBadResponse(
        data,
        "WARNING: While publishing a prompt template PromptLayer had the following error"
      );
    }
  }
  return data as PublishPromptTemplateResponse;
};

const getAllPromptTemplates = async (
  apiKey: string,
  baseURL: string,
  params?: Partial<Pagination>,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<Array<ListPromptTemplatesResponse>> => {
  const url = new URL(`${baseURL}/prompt-templates`);
  Object.entries(params || {}).forEach(([key, value]) =>
    url.searchParams.append(key, value.toString())
  );
  const response = await fetchWithRetry(url, {
    headers: { "Content-Type": "application/json", "X-API-KEY": apiKey, ...getCommonHeaders() },
  }, requestOptions);
  const data = await response.json();
  if (response.status !== 200) {
    const errorMessage =
      data.message || data.error || "Failed to fetch prompt templates";
    if (throwOnError) {
      throw new Error(errorMessage);
    } else {
      warnOnBadResponse(
        data,
        "WARNING: While fetching all prompt templates PromptLayer had the following error"
      );
      return [];
    }
  }
  return (data.items ?? []) as Array<ListPromptTemplatesResponse>;
};

// Ably previously served this workflow WebSocket layer; Centrifugo is now the sole client.
const waitForWorkflowCompletion = async (
  params: WaitForWorkflowCompletionParams
): Promise<any> => {
  const url = new URL(`${params.baseURL}/connection/websocket`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  const client = new Centrifuge(url.toString(), { token: params.token });
  const sub = client.newSubscription(params.channelName);

  return new Promise((resolve, reject) => {
    const cleanupWithResolve = (data: any) => {
      cleanup();
      resolve(data);
    };

    const listener = makeMessageListener(
      params.baseURL,
      { resolve: cleanupWithResolve, reject },
      params.executionId,
      params.returnAllOutputs,
      params.headers
    );

    sub.on("publication", (message) => {
      listener({
        name: message.data.message_name,
        data: message.data.data,
      });
    });

    const timeout = setTimeout(() => {
      reject(
        new Error("Workflow execution did not complete properly (timeout)")
      );
    }, params.timeout);

    const cleanup = () => {
      clearTimeout(timeout);
      sub.unsubscribe();
      client.disconnect();
    };

    sub.on("error", (err) => {
      cleanup();
      reject(`Centrifugo subscription error: ${err}`);
    });

    client.on("error", (err) => {
      cleanup();
      reject(`Centrifugo client error: ${err}`);
    });

    sub.subscribe();
    client.connect();
  });
};

export const runWorkflowRequest = async ({
  workflow_name,
  input_variables,
  metadata = {},
  workflow_label_name = null,
  workflow_version_number = null,
  return_all_outputs = false,
  api_key,
  timeout = 3600000, // Default timeout is 1 hour in milliseconds
  baseURL,
}: RunWorkflowRequestParams): Promise<WorkflowResponse> => {
  const payload = {
    input_variables,
    metadata,
    workflow_label_name,
    workflow_version_number,
    return_all_outputs,
  };

  const headers = { "Content-Type": "application/json", "X-API-KEY": api_key, ...getCommonHeaders() };

  try {
    const response = await fetchWithRetry(
      `${baseURL}/workflows/${encodeURIComponent(workflow_name)}/run`,
      {
        method: "POST",
        headers: headers,
        body: JSON.stringify(payload),
      }
    );

    if (response.status !== 201) {
      const errorData = await response.json().catch(() => ({}));
      return {
        success: false,
        message: `Failed to run workflow: ${
          errorData.error || response.statusText
        }`,
      };
    }

    const result = await response.json();
    if (result.warning) {
      console.warn(`WARNING: ${result.warning}`);
    }
    const execution_id = result.workflow_version_execution_id;
    if (!execution_id) {
      console.log("No execution ID returned from workflow run");
      return { success: false, message: "Failed to run workflow" };
    }

    const channel_name = `workflow_updates:${execution_id}`;
    const ws_response = await fetchWithRetry(
      `${baseURL}/ws-token-request-library?capability=${channel_name}`,
      {
        method: "POST",
        headers: headers,
      }
    );

    const ws_token_response = await ws_response.json();
    const token = ws_token_response.token_details.token;

    const params: WaitForWorkflowCompletionParams = {
      token,
      channelName: channel_name,
      executionId: execution_id,
      returnAllOutputs: return_all_outputs,
      headers: headers,
      timeout: timeout,
      baseURL: baseURL,
    };
    return waitForWorkflowCompletion(params);
  } catch (error) {
    console.error(
      `Failed to run workflow: ${
        error instanceof Error ? error.message : error
      }`
    );
    throw error;
  }
};

async function* proxyGenerator<Item>(
  apiKey: string,
  baseURL: string,
  generator: AsyncIterable<Item>,
  body: TrackRequest,
  throwOnError: boolean = true
) {
  const results = [];
  for await (const value of generator) {
    yield body.return_pl_id ? [value, null] : value;
    results.push(value);
  }
  const request_response = cleaned_result(results, body.function_name);
  const response = await promptLayerApiRequest(
    apiKey,
    baseURL,
    {
      ...body,
      request_response,
      request_end_time: new Date().toISOString(),
    },
    throwOnError
  );
  if (response) {
    if (body.return_pl_id) {
      const request_id = (response as any)[1];
      const lastResult = results.at(-1);
      yield [lastResult, request_id];
    }
  }
}

const warnOnBadResponse = (request_response: any, main_message: string) => {
  try {
    console.warn(`${main_message}: ${request_response.message}`);
  } catch (e) {
    console.warn(`${main_message}: ${request_response}`);
  }
};

const trackRequest = async (
  baseURL: string,
  body: TrackRequest,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
) => {
  try {
    const response = await fetchWithRetry(`${baseURL}/track-request`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getCommonHeaders() },
      body: JSON.stringify(body),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 200) {
      const errorMessage =
        data.message || data.error || "Failed to track request";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While logging your request, PromptLayer experienced the following error:"
        );
      }
    }
    return data;
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While logging your request PromptLayer had the following error: ${e}`
    );
  }
  return {};
};

const openaiChatRequest = async (client: TypeOpenAI, kwargs: any) => {
  return await client.chat.completions.create(kwargs);
};

const openaiCompletionsRequest = async (client: TypeOpenAI, kwargs: any) => {
  return await client.completions.create(kwargs);
};

const MAP_TYPE_TO_OPENAI_FUNCTION = {
  chat: openaiChatRequest,
  completion: openaiCompletionsRequest,
};

// Older openai-node releases have no `decisions` resource; fall back to a raw POST.
const openaiDecisionsCreate = async (client: any, kwargs: any) =>
  client.decisions
    ? client.decisions.create(kwargs)
    : client.post("/decisions", { body: kwargs });

const openaiRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any,
  providerOptions: Record<string, unknown> = {}
) => {
  const OpenAI = requireOpenAI("openai").default;
  const client = new OpenAI({
    baseURL: kwargs.baseURL,
    apiKey: kwargs.apiKey,
    ...providerOptions,
  });

  delete kwargs?.apiKey;
  delete kwargs?.baseURL;

  const api_type = promptBlueprint.metadata?.model?.api_type;
  if (api_type === "chat-completions") {
    const requestToMake =
      MAP_TYPE_TO_OPENAI_FUNCTION[promptBlueprint.prompt_template.type];
    return await requestToMake(client, kwargs);
  } else if (api_type === "images") {
    return await client.images.generate(kwargs);
  } else if (api_type === "decisions") {
    return await openaiDecisionsCreate(client, kwargs);
  } else {
    return await client.responses.create(kwargs);
  }
};

const camelToSnake = (str: string): string =>
  str.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

// The OpenRouter TS SDK returns camelCase runtime objects. PromptLayer's backend
// maps OpenRouter logs with the OpenAI (snake_case wire) request mapper, so we
// deep-convert keys back to the OpenAI-compatible wire shape before logging.
const convertKeysToSnakeCase = <T>(obj: T): T => {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj))
    return obj.map((item) => convertKeysToSnakeCase(item)) as T;
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [
      camelToSnake(key),
      convertKeysToSnakeCase(value),
    ])
  ) as T;
};

const toWireResponse = (sdkResponse: any) =>
  convertKeysToSnakeCase(JSON.parse(JSON.stringify(sdkResponse ?? {})));

const OPENROUTER_VIDEO_TERMINAL_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "expired",
]);

const runOpenrouterVideoJob = async (
  client: any,
  kwargs: any,
  maxWaitMs = 300000
) => {
  let job: any = await client.videoGeneration.generate({
    videoGenerationRequest: kwargs,
  });
  const jobId = job?.id;
  let status = job?.status;

  const deadline = Date.now() + maxWaitMs;
  while (jobId && !OPENROUTER_VIDEO_TERMINAL_STATES.has(status)) {
    if (Date.now() >= deadline) {
      job = {
        ...job,
        status: status || "pending",
        error:
          job?.error ||
          "Video generation timed out while polling for completion",
      };
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
    job = await client.videoGeneration.getGeneration({ jobId });
    status = job?.status;
  }

  const urls = job?.unsignedUrls ?? job?.unsigned_urls ?? [];
  const data = (urls as string[])
    .filter(Boolean)
    .map((url) => ({ url, media_type: "video" }));

  return {
    id: job?.id,
    status: job?.status,
    error: job?.error ?? null,
    generation_id: job?.generationId ?? job?.generation_id ?? null,
    data,
    usage: job?.usage ? convertKeysToSnakeCase(job.usage) : null,
  };
};

// Fully drain the OpenRouter `tts.createSpeech` audio body into a single
// buffer. The SDK returns a web `ReadableStream<Uint8Array>`, but guard for
// other shapes (Buffer/Uint8Array, or something exposing `arrayBuffer`).
const readOpenrouterAudioBytes = async (stream: any): Promise<Buffer> => {
  if (stream instanceof Uint8Array || Buffer.isBuffer(stream)) {
    return Buffer.from(stream);
  }
  if (typeof stream?.getReader === "function") {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  }
  if (typeof stream?.arrayBuffer === "function") {
    return Buffer.from(await stream.arrayBuffer());
  }
  return Buffer.from(stream ?? []);
};

// Synthesize speech via `tts.createSpeech` and normalize the raw audio into an
// OpenAI-images-like dict (base64) so PromptLayer's inbound mapper / media
// display treat it like the other OpenRouter media endpoints.
const runOpenrouterSpeech = async (client: any, kwargs: any) => {
  const outputFormat = (
    kwargs?.response_format ??
    kwargs?.responseFormat ??
    "mp3"
  ).toLowerCase();
  const speechRequest: Record<string, any> = {
    input: kwargs?.input,
    model: kwargs?.model,
    voice: kwargs?.voice,
    responseFormat: outputFormat,
  };
  if (kwargs?.speed !== undefined) speechRequest.speed = kwargs.speed;

  const audio = await client.tts.createSpeech({ speechRequest });
  const bytes = await readOpenrouterAudioBytes(audio);
  return {
    id: null,
    data: [{ b64_json: bytes.toString("base64") }],
    output_format: outputFormat,
    usage: {},
  };
};

// Inject `usage: { include: true }` into chat-completion request bodies so
// OpenRouter returns spend (`usage.cost`) inline. The SDK's typed `ChatRequest`
// (a strict zod object) strips unknown fields, so we add it at the HTTP layer
// via a `beforeRequest` hook. Best-effort: any failure leaves the request as-is.
const enableOpenrouterUsageAccounting = async (
  req: Request
): Promise<Request> => {
  try {
    if (!new URL(req.url).pathname.endsWith("/chat/completions")) {
      return req;
    }
    const text = await req.clone().text();
    if (!text) {
      return req;
    }
    const data = JSON.parse(text);
    if (typeof data !== "object" || data === null || "usage" in data) {
      return req;
    }
    data.usage = { include: true };
    return new Request(req, { body: JSON.stringify(data) });
  } catch {
    return req;
  }
};

const OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";

// OpenRouter decisions are a plain JSON POST (the SDK has no decisions
// resource) under their own base path, so only the API key carries over
// (matching the backend).
const openrouterDecisionsRequest = async (kwargs: any) => {
  const apiKey = kwargs.apiKey || process.env.OPENROUTER_API_KEY;
  // run() logs these same kwargs to PromptLayer, so credentials must not stay on them.
  delete kwargs.apiKey;
  delete kwargs.baseURL;
  if (!apiKey) {
    throw new Error(
      "OpenRouter API key missing: set OPENROUTER_API_KEY or configure an OpenRouter provider."
    );
  }
  const response = await fetch(OPENROUTER_DECISIONS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(kwargs),
    signal: AbortSignal.timeout(
      Number(process.env.OPENROUTER_TIMEOUT_MS) || 600_000
    ),
  });
  if (!response.ok) {
    // `status` lets error tracking categorize auth and rate-limit failures.
    throw Object.assign(
      new Error(
        `OpenRouter decisions request failed with status ${response.status}: ${await response.text()}`
      ),
      { status: response.status }
    );
  }
  return await response.json();
};

const openrouterRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any
) => {
  if (promptBlueprint.metadata?.model?.api_type === "decisions") {
    return await openrouterDecisionsRequest(kwargs);
  }

  // @openrouter/sdk is ESM-only, so use dynamic import (matches the Mistral /
  // Gemini pattern) to stay correct in both the CJS and ESM builds.
  const { OpenRouter, HTTPClient } = await import("@openrouter/sdk");
  const serverURL = kwargs.baseURL;
  const httpClient = new HTTPClient();
  httpClient.addHook("beforeRequest", enableOpenrouterUsageAccounting);
  const client = new OpenRouter({
    apiKey: kwargs.apiKey || process.env.OPENROUTER_API_KEY,
    // Bound request time so slow media generation surfaces as a timeout instead
    // of hanging forever. Override via OPENROUTER_TIMEOUT_MS.
    timeoutMs: Number(process.env.OPENROUTER_TIMEOUT_MS) || 600_000,
    httpClient,
    ...(serverURL ? { serverURL } : {}),
  });

  delete kwargs?.apiKey;
  delete kwargs?.baseURL;

  const api_type = promptBlueprint.metadata?.model?.api_type;

  if (api_type === "images") {
    delete kwargs?.stream;
    return toWireResponse(
      await client.images.generate({ imageGenerationRequest: kwargs })
    );
  }

  if (api_type === "video") {
    delete kwargs?.stream;
    return await runOpenrouterVideoJob(client, kwargs);
  }

  if (api_type === "speech") {
    delete kwargs?.stream;
    return await runOpenrouterSpeech(client, kwargs);
  }

  const result = await client.chat.send({ chatRequest: kwargs });
  // Streaming returns an async-iterable EventStream consumed by streamResponse.
  if (kwargs?.stream) {
    return result;
  }
  return toWireResponse(result);
};

const azureOpenAIRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any,
  providerOptions: Record<string, unknown> = {}
) => {
  const { AzureOpenAI } = requireOpenAI("openai");
  const client = new AzureOpenAI({
    endpoint: process.env.AZURE_OPENAI_ENDPOINT || kwargs.baseURL,
    apiVersion: process.env.OPENAI_API_VERSION || kwargs.apiVersion,
    apiKey: process.env.AZURE_OPENAI_API_KEY || kwargs.apiKey,
    ...providerOptions,
  });
  delete kwargs?.baseURL;
  delete kwargs?.apiVersion;
  delete kwargs?.apiKey;

  const api_type = promptBlueprint.metadata?.model?.api_type;

  if (api_type === "chat-completions") {
    const requestToMake = MAP_TYPE_TO_OPENAI_FUNCTION[promptBlueprint.prompt_template.type];
    return await requestToMake(client, kwargs);
  } else if (api_type === "images") {
    return await client.images.generate(kwargs);
  } else {
    return await client.responses.create(kwargs);
  }
};

const anthropicChatRequest = async (
  client: TypeAnthropic | AnthropicVertex | AnthropicBedrock,
  kwargs: any
) => {
  return client.messages.create(kwargs);
};

const anthropicCompletionsRequest = async (
  client: TypeAnthropic | AnthropicBedrock,
  kwargs: any
) => {
  return client.completions.create(kwargs);
};

const MAP_TYPE_TO_ANTHROPIC_FUNCTION = {
  chat: anthropicChatRequest,
  completion: anthropicCompletionsRequest,
};

const anthropicRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any,
  providerOptions: Record<string, unknown> = {}
) => {
  const Anthropic = requireProviderSDK("@anthropic-ai/sdk").default;
  const client = new Anthropic({
    baseURL: kwargs.baseURL,
    apiKey: kwargs.apiKey,
    ...providerOptions,
  });
  const requestToMake =
    MAP_TYPE_TO_ANTHROPIC_FUNCTION[promptBlueprint.prompt_template.type];
  return requestToMake(client, kwargs);
};

const utilLogRequest = async (
  apiKey: string,
  baseURL: string,
  body: LogRequest,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<RequestLog | null> => {
  try {
    const response = await fetchWithRetry(`${baseURL}/log-request`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-KEY": apiKey, ...getCommonHeaders() },
      body: JSON.stringify(body),
    }, requestOptions);
    const data = await response.json();
    if (response.status !== 201) {
      const errorMessage =
        data.message || data.error || "Failed to log request";
      if (throwOnError) {
        throw new Error(errorMessage);
      } else {
        warnOnBadResponse(
          data,
          "WARNING: While logging your request PromptLayer had the following error"
        );
        return null;
      }
    }
    return data;
  } catch (e) {
    if (throwOnError) {
      throw e;
    }
    console.warn(
      `WARNING: While tracking your prompt PromptLayer had the following error: ${e}`
    );
    return null;
  }
};

const googleChatRequest = async (model_client: any, kwargs: any) => {
  const history = kwargs?.history;
  const generationConfig = kwargs?.generationConfig;
  const lastMessage =
    history.length > 0 ? history[history.length - 1]?.parts : "";
  const chat = model_client.chats.create({
    model: kwargs?.model,
    history: history.slice(0, -1) ?? [],
    config: generationConfig,
  });

  if (kwargs?.stream)
    return await chat.sendMessageStream({ message: lastMessage });
  return await chat.sendMessage({ message: lastMessage });
};

const googleCompletionsRequest = async (
  model_client: any,
  { stream, ...kwargs }: any
) => {
  if (stream) return await model_client.generateContentStream({ ...kwargs });
  return await model_client.generateContent({ ...kwargs });
};

const MAP_TYPE_TO_GOOGLE_FUNCTION = {
  chat: googleChatRequest,
  completion: googleCompletionsRequest,
};

const googleRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any
) => {
  const { GoogleGenAI } = requireProviderSDK("@google/genai");

  const geminiAPI = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
  const project =
    process.env.VERTEX_AI_PROJECT_ID ||
    process.env.GOOGLE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT;
  const location =
    process.env.VERTEX_AI_PROJECT_LOCATION ||
    process.env.GOOGLE_PROJECT_LOCATION ||
    process.env.GOOGLE_CLOUD_PROJECT_LOCATION;
  const googleAuthOptions = {
    keyFilename: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    projectId: project,
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  };

  const genAI = geminiAPI
    ? new GoogleGenAI({ apiKey: geminiAPI })
    : new GoogleGenAI({
        vertexai: true,
        project: project,
        location: location,
        googleAuthOptions,
      });
  const requestToMake =
    MAP_TYPE_TO_GOOGLE_FUNCTION[promptBlueprint.prompt_template.type];

  return await requestToMake(genAI, kwargs);
};

const snakeToCamel = (str: string): string =>
  str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

const convertKeysToCamelCase = <T>(
  obj: T,
  ignoreValuesWithKeys: Set<string> = new Set()
): T => {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj))
    return obj.map((item) =>
      convertKeysToCamelCase(item, ignoreValuesWithKeys)
    ) as T;

  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => {
      if (ignoreValuesWithKeys.has(key)) {
        return [snakeToCamel(key), value];
      }
      return [
        snakeToCamel(key),
        convertKeysToCamelCase(value, ignoreValuesWithKeys),
      ];
    })
  ) as T;
};

const configureProviderSettings = (
  promptBlueprint: any,
  customProvider: any,
  modelParameterOverrides: any = {},
  stream: boolean = false
) => {
  const provider_type =
    customProvider?.client ?? promptBlueprint.metadata?.model?.provider;
  const api_type = promptBlueprint.metadata?.model?.api_type;

  if (!provider_type) {
    throw new Error(
      "Provider type not found in prompt blueprint or custom provider"
    );
  }

  if (api_type === "decisions" && stream) {
    throw new Error("The Decisions API does not support streaming.");
  }

  let kwargs = {
    ...(promptBlueprint.llm_kwargs || {}),
    ...(api_type === "decisions" ? {} : { stream }),
  };

  if (
    ["google", "vertexai"].includes(provider_type) &&
    promptBlueprint.metadata?.model?.name.startsWith("gemini")
  )
    kwargs = convertKeysToCamelCase(
      kwargs,
      new Set(["function_declarations", "properties"])
    );

  const providerConfig = {
    baseURL: customProvider?.base_url ?? promptBlueprint.provider_base_url?.url,
    apiKey: customProvider?.api_key,
  };

  Object.entries(providerConfig).forEach(([key, value]) => {
    if (value !== undefined) {
      kwargs[key] = value;
    }
  });

  if (stream && STREAMING_PROVIDERS_WITH_USAGE.includes(provider_type as any)) {
    const openrouterChat =
      provider_type === "openrouter" && (api_type === "chat" || !api_type);
    const openaiChat =
      provider_type !== "openrouter" &&
      (api_type === "chat-completions" || !api_type);
    if (openrouterChat || openaiChat) {
      kwargs.stream_options = { include_usage: true };
    }
  }

  return { provider_type, kwargs };
};

const getProviderConfig = (provider_type: string, promptTemplate: any) => {
  const providerMap =
    MAP_PROVIDER_TO_FUNCTION_NAME[
      provider_type as keyof typeof MAP_PROVIDER_TO_FUNCTION_NAME
    ];

  if (!providerMap) {
    throw new Error(`Unsupported provider type: ${provider_type}`);
  }

  const templateType = promptTemplate.type as keyof typeof providerMap;
  const config = providerMap[templateType];

  if (!config) {
    throw new Error(
      `Unsupported template type '${promptTemplate.type}' for provider '${provider_type}'`
    );
  }

  return config;
};

const vertexaiRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any
) => {
  const model = promptBlueprint.metadata?.model;
  if (!model) throw new Error("Model metadata not found in prompt blueprint");
  if (model.name.startsWith("gemini"))
    return googleRequest(promptBlueprint, kwargs);
  if (model.name.startsWith("claude")) {
    const { AnthropicVertex } = await import("@anthropic-ai/vertex-sdk");
    const client = new AnthropicVertex({ baseURL: kwargs.baseURL });
    if (promptBlueprint.prompt_template.type === "chat")
      return anthropicChatRequest(client, kwargs);
    throw new Error(
      `Unsupported prompt template type '${promptBlueprint.prompt_template.type}' for Anthropic Vertex AI`
    );
  }
  throw new Error(
    `Unsupported model name '${model.name}' for Vertex AI request`
  );
};

const amazonBedrockRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any
) => {
  const { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand } =
    await import("@aws-sdk/client-bedrock-runtime");
  const client = new BedrockRuntimeClient({
    credentials: {
      accessKeyId: kwargs?.aws_access_key || process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey:
        kwargs?.aws_secret_key || process.env.AWS_SECRET_ACCESS_KEY,
      sessionToken: kwargs?.aws_session_token || process.env.AWS_SESSION_TOKEN,
    },
    region:
      kwargs?.aws_region ||
      process.env.AWS_REGION ||
      process.env.AWS_DEFAULT_REGION ||
      "us-east-1",
  });

  if (kwargs?.stream) {
    delete kwargs.stream;
    const command = new ConverseStreamCommand({
      ...kwargs,
    });
    return await client.send(command);
  } else {
    delete kwargs?.stream;
    const command = new ConverseCommand({
      ...kwargs,
    });
    return await client.send(command);
  }
};

const anthropicBedrockRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any
) => {
  const { AnthropicBedrock } = await import("@anthropic-ai/bedrock-sdk");
  const client = new AnthropicBedrock({
    awsAccessKey: kwargs.aws_access_key,
    awsSecretKey: kwargs.aws_secret_key,
    awsRegion: kwargs.aws_region,
    awsSessionToken: kwargs.aws_session_token,
    baseURL: kwargs.base_url,
  });

  const requestToMake =
    MAP_TYPE_TO_ANTHROPIC_FUNCTION[promptBlueprint.prompt_template.type];
  return requestToMake(client, kwargs);
};

const mistralRequest = async (
  promptBlueprint: GetPromptTemplateResponse,
  kwargs: any
) => {
  const { Mistral } = await import("@mistralai/mistralai");
  const client = new Mistral({ apiKey: process.env.MISTRAL_API_KEY });
  kwargs = convertKeysToCamelCase(kwargs, new Set());
  if (kwargs?.stream) {
    delete kwargs.stream;
    return await client.chat.stream(kwargs);
  }
  delete kwargs.stream;
  return await client.chat.complete(kwargs);
};

export const readEnv = (env: string): string | undefined => {
  if (typeof (globalThis as any).process !== "undefined")
    return (globalThis as any).process.env?.[env]?.trim() ?? undefined;

  if (typeof (globalThis as any).Deno !== "undefined")
    return (globalThis as any).Deno.env?.get?.(env)?.trim();
  return undefined;
};

export const requirePromptLayerApiKey = (apiKey?: string): string => {
  if (apiKey !== undefined) {
    const explicitApiKey = apiKey.trim();
    if (!explicitApiKey) {
      throw new Error(
        "PromptLayer API key not provided. Please set PROMPTLAYER_API_KEY or pass apiKey."
      );
    }
    return explicitApiKey;
  }

  const envApiKey = readEnv("PROMPTLAYER_API_KEY");
  if (!envApiKey) {
    throw new Error(
      "PromptLayer API key not provided. Please set PROMPTLAYER_API_KEY or pass apiKey."
    );
  }

  return envApiKey;
};

export {
  amazonBedrockRequest,
  anthropicBedrockRequest,
  anthropicRequest,
  azureOpenAIRequest,
  configureProviderSettings,
  getAllPromptTemplates,
  getPromptTemplate,
  getProviderConfig,
  googleRequest,
  mistralRequest,
  openaiRequest,
  openrouterRequest,
  promptlayerApiHandler,
  promptLayerApiRequest,
  promptLayerCreateGroup,
  promptLayerTrackGroup,
  promptLayerTrackMetadata,
  promptLayerTrackPrompt,
  promptLayerTrackScore,
  publishPromptTemplate,
  trackRequest,
  utilLogRequest,
  vertexaiRequest,
  warnOnBadResponse,
};
