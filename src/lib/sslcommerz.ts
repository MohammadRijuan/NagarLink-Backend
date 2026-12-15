import config from "../config";

export interface SslCommerzResponse {
  status?: string;
  failedreason?: string;
  GatewayPageURL?: string;
  redirectGatewayURL?: string;
  tran_id?: string;
  val_id?: string;
  [key: string]: unknown;
}

export interface SslCommerzTransactionQuery extends SslCommerzResponse {
  APIConnect?: string;
  element?: SslCommerzResponse[];
}

const SANDBOX_BASE_URL = "https://sandbox.sslcommerz.com";
const LIVE_BASE_URL = "https://securepay.sslcommerz.com";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 2;

const transientNetworkCodes = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

const getErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error)) return undefined;
  const withCode = error as Error & { code?: string; cause?: unknown };
  if (typeof withCode.code === "string") return withCode.code;
  if (withCode.name === "TimeoutError" || withCode.name === "AbortError") {
    return "REQUEST_TIMEOUT";
  }
  return getErrorCode(withCode.cause);
};

const isTransientNetworkError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;

  const withCode = error as Error & { code?: string; cause?: unknown };
  return (
    (typeof withCode.code === "string" && transientNetworkCodes.has(withCode.code)) ||
    isTransientNetworkError(withCode.cause)
  );
};

export const getSslCommerzBaseUrl = (): string => {
  if (
    !config.ssl_base_url?.trim() ||
    !config.ssl_store_id?.trim() ||
    !config.ssl_store_password?.trim()
  ) {
    throw new Error("SSLCommerz configuration is missing");
  }

  const expectedUrl = config.ssl_is_live ? LIVE_BASE_URL : SANDBOX_BASE_URL;
  let configuredUrl: URL;

  try {
    configuredUrl = new URL(config.ssl_base_url.trim());
  } catch {
    throw new Error("SSLCommerz base URL is invalid");
  }

  const expected = new URL(expectedUrl);
  if (
    configuredUrl.protocol !== "https:" ||
    configuredUrl.origin !== expected.origin ||
    configuredUrl.pathname !== "/" ||
    configuredUrl.search ||
    configuredUrl.hash ||
    configuredUrl.username ||
    configuredUrl.password
  ) {
    throw new Error("SSLCommerz base URL does not match the configured mode");
  }

  return expectedUrl;
};

export const assertSslCommerzConfiguration = (): void => {
  getSslCommerzBaseUrl();
};

export const isSslCommerzGatewayUrl = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    const gatewayUrl = new URL(value);
    return (
      gatewayUrl.protocol === "https:" &&
      gatewayUrl.origin === new URL(getSslCommerzBaseUrl()).origin &&
      !gatewayUrl.username &&
      !gatewayUrl.password
    );
  } catch {
    return false;
  }
};

const fetchWithRetry = async (
  url: string,
  init: RequestInit,
): Promise<Response> => {
  const host = new URL(url).hostname;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const canRetryResponse = response.status === 429 || response.status >= 500;
      if (canRetryResponse && attempt < MAX_ATTEMPTS) {
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
        continue;
      }

      return response;
    } catch (error) {
      lastError = error;
      if (attempt >= MAX_ATTEMPTS || !isTransientNetworkError(error)) {
        const code = getErrorCode(error);
        throw new Error(
          `Could not reach SSLCommerz at ${host}${code ? ` (${code})` : ""}`,
          { cause: error },
        );
      }

      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }

  const code = getErrorCode(lastError);
  throw new Error(
    `Could not reach SSLCommerz at ${host}${code ? ` (${code})` : ""}`,
    { cause: lastError },
  );
};

const readGatewayJson = async (
  response: Response,
  action:
    | "session creation"
    | "transaction validation"
    | "transaction status query",
): Promise<SslCommerzResponse> => {
  if (!response.ok) {
    throw new Error(`SSLCommerz ${action} returned HTTP ${response.status}`);
  }

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error(`SSLCommerz ${action} returned invalid JSON`);
  }

  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error(`SSLCommerz ${action} returned an invalid response`);
  }

  return result as SslCommerzResponse;
};

export const createSslCommerzSession = async (
  payload: Record<string, string>,
): Promise<SslCommerzResponse> => {
  const baseUrl = getSslCommerzBaseUrl();

  const formData = new URLSearchParams({
    store_id: config.ssl_store_id!.trim(),
    store_passwd: config.ssl_store_password!.trim(),
    ...payload,
  });

  const response = await fetchWithRetry(`${baseUrl}/gwprocess/v4/api.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: formData,
  });

  return readGatewayJson(response, "session creation");
};

export const validateSslCommerzPayment = async (
  valId: string,
): Promise<SslCommerzResponse> => {
  const baseUrl = getSslCommerzBaseUrl();

  const params = new URLSearchParams({
    val_id: valId,
    store_id: config.ssl_store_id!.trim(),
    store_passwd: config.ssl_store_password!.trim(),
    format: "json",
  });

  const response = await fetchWithRetry(
    `${baseUrl}/validator/api/validationserverAPI.php?${params.toString()}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
    },
  );

  return readGatewayJson(response, "transaction validation");
};

export const querySslCommerzTransaction = async (
  tranId: string,
): Promise<SslCommerzTransactionQuery> => {
  const baseUrl = getSslCommerzBaseUrl();
  const params = new URLSearchParams({
    tran_id: tranId,
    store_id: config.ssl_store_id!.trim(),
    store_passwd: config.ssl_store_password!.trim(),
    format: "json",
  });

  const response = await fetchWithRetry(
    `${baseUrl}/validator/api/merchantTransIDvalidationAPI.php?${params.toString()}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
    },
  );

  return (await readGatewayJson(
    response,
    "transaction status query",
  )) as SslCommerzTransactionQuery;
};
