import { promptLayerCreateGroup, type RequestOptions } from "@/utils/utils";

export class GroupManager {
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

  create = () =>
    promptLayerCreateGroup(
      this.apiKey,
      this.baseURL,
      this.throwOnError,
      this.requestOptions
    );
}
