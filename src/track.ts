import { TrackGroup, TrackMetadata, TrackPrompt, TrackScore } from "@/types";
import {
  promptLayerTrackGroup,
  promptLayerTrackMetadata,
  promptLayerTrackPrompt,
  promptLayerTrackScore,
  type RequestOptions,
} from "@/utils/utils";

const metadata = (
  apiKey: string,
  baseURL: string,
  body: TrackMetadata,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  if (!(body.metadata instanceof Object)) {
    throw new Error("Please provide a dictionary of metadata.");
  }
  for (const [key, value] of Object.entries(body.metadata)) {
    if (typeof key !== "string" || typeof value !== "string") {
      throw new Error(
        "Please provide a dictionary of metadata with key value pair of strings."
      );
    }
  }
  return promptLayerTrackMetadata(apiKey, baseURL, body, throwOnError, requestOptions);
};

const score = (
  apiKey: string,
  baseURL: string,
  body: TrackScore,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  if (typeof body.score !== "number") {
    throw new Error("Score must be a number");
  }
  if (body.score < 0 || body.score > 100) {
    throw new Error("Score must be a number between 0 and 100.");
  }
  return promptLayerTrackScore(apiKey, baseURL, body, throwOnError, requestOptions);
};

const prompt = (
  apiKey: string,
  baseURL: string,
  body: TrackPrompt,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
): Promise<boolean> => {
  if (!(body.prompt_input_variables instanceof Object)) {
    throw new Error("Prompt template input variable dictionary not provided.");
  }
  return promptLayerTrackPrompt(apiKey, baseURL, body, throwOnError, requestOptions);
};

const group = (
  apiKey: string,
  baseURL: string,
  body: TrackGroup,
  throwOnError: boolean = true,
  requestOptions: RequestOptions = {}
) => promptLayerTrackGroup(apiKey, baseURL, body, throwOnError, requestOptions);

export class TrackManager {
  apiKey: string;
  baseURL: string;
  throwOnError: boolean;
  private requestOptions: RequestOptions;

  constructor(
    apiKey: string,
    baseURL: string,
    throwOnError: boolean = true,
    requestOptions: RequestOptions = {}
  ) {
    this.apiKey = apiKey;
    this.baseURL = baseURL;
    this.throwOnError = throwOnError;
    this.requestOptions = requestOptions;
  }

  group = (body: TrackGroup) =>
    group(this.apiKey, this.baseURL, body, this.throwOnError, this.requestOptions);

  metadata = (body: TrackMetadata) =>
    metadata(this.apiKey, this.baseURL, body, this.throwOnError, this.requestOptions);

  prompt = (body: TrackPrompt) =>
    prompt(this.apiKey, this.baseURL, body, this.throwOnError, this.requestOptions);

  score = (body: TrackScore) =>
    score(this.apiKey, this.baseURL, body, this.throwOnError, this.requestOptions);
}
