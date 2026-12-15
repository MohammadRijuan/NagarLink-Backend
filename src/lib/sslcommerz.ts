import config from "../config";


interface SslCommerzResponse {
  status?: string;
  failedreason?: string;
  GatewayPageURL?: string;
  redirectGatewayURL?: string;
  tran_id?: string;
  val_id?: string;
  [key: string]: unknown;
}

const getBaseUrl = () => {
  if (!config.ssl_base_url || !config.ssl_store_id || !config.ssl_store_password) {
    throw new Error("SSLCommerz configuration is missing");
  }

  return config.ssl_base_url.replace(/\/+$/, "");
};

// Serverless hosts can hit transient connect timeouts to the gateway, so each
// call gets a few attempts before the error is surfaced to the caller.
const fetchWithRetry = async (
  url: string,
  init: RequestInit,
  attempts = 3,
): Promise<Response> => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      }
    }
  }

  const cause = lastError as { cause?: { code?: string }; code?: string };
  const errorCode = cause?.cause?.code ?? cause?.code;
  const host = new URL(url).hostname;

  // Keep the original fetch error attached so Vercel logs include its cause
  // (for example UND_ERR_CONNECT_TIMEOUT or a DNS error).
  throw new Error(
    `Could not reach SSLCommerz at ${host}${errorCode ? ` (${errorCode})` : ""}`,
    { cause: lastError },
  );
};

export const createSslCommerzSession = async (
  payload: Record<string, string>,
): Promise<SslCommerzResponse> => {
  const baseUrl = getBaseUrl();

  const formData = new URLSearchParams({
    store_id: config.ssl_store_id!,
    store_passwd: config.ssl_store_password!,
    ...payload,
  });

  const response = await fetchWithRetry(`${baseUrl}/gwprocess/v4/api.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: formData,
  });

  if (!response.ok) {
    throw new Error("Failed to connect to SSLCommerz");
  }

  return (await response.json()) as SslCommerzResponse;
};

export const validateSslCommerzPayment = async (
  valId: string,
): Promise<SslCommerzResponse> => {
  const baseUrl = getBaseUrl();

  const params = new URLSearchParams({
    val_id: valId,
    store_id: config.ssl_store_id!,
    store_passwd: config.ssl_store_password!,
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

  if (!response.ok) {
    throw new Error("Failed to validate SSLCommerz transaction");
  }

  return (await response.json()) as SslCommerzResponse;
};
