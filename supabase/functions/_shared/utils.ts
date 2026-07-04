export const DB_TIMEOUT_ERROR = "DB_TIMEOUT";

export async function withTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
): Promise<T> {
  let timerId: number | NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => reject(new Error(DB_TIMEOUT_ERROR)), timeoutMs);
  });

  try {
    return await Promise.race([Promise.resolve(promise), timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

export async function fetchWithRetry(
  url: string,
  options?: RequestInit,
  maxRetries: number = 3
): Promise<Response> {
  let attempt = 0;
  
  while (attempt <= maxRetries) {
    const response = await fetch(url, options);
    
    // Retry on 429 Too Many Requests or 5xx Server Errors
    if (response.status === 429 || response.status >= 500) {
      if (attempt === maxRetries) {
        return response;
      }
      
      attempt++;
      // Exponential backoff: 1000ms, 2000ms, 4000ms
      const baseDelay = 1000 * Math.pow(2, attempt - 1);
      // Jitter: 0 to 1000ms
      const jitter = Math.random() * 1000;
      const delay = baseDelay + jitter;
      
      console.warn(`[Warn] HTTP ${response.status} from ${url.split('?')[0]}. Retrying in ${Math.round(delay)}ms... (Attempt ${attempt}/${maxRetries})`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    } else {
      return response;
    }
  }
  
  throw new Error("fetchWithRetry exceeded max retries");
}
