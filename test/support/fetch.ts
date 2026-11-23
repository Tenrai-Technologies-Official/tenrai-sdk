export interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

export type Answer = Response | Error | ((seen: Seen) => Response | Promise<Response>);

/** A fetch that answers from a script and records every request. */
export function scriptedFetch(answers: Answer[]): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const request = new Request(input, init);
    const entry: Seen = {
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: await request.text(),
    };
    seen.push(entry);
    const answer = answers.shift();
    if (answer === undefined) {
      throw new Error(`no scripted answer for ${entry.method} ${entry.url.pathname}`);
    }
    if (answer instanceof Error) {
      throw answer;
    }
    const signal = init.signal;
    if (signal?.aborted) {
      throw signal.reason;
    }
    const result = Promise.resolve(typeof answer === "function" ? answer(entry) : answer);
    if (!signal) {
      return result;
    }
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      result.then(resolve, reject);
    });
  };
  return { fetch: fetcher as typeof fetch, seen };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function apiError(status: number, code: string, message: string, retry?: number): Response {
  return json({ api_version: 1, code, message, retry_after_millis: retry ?? null }, status);
}

export type Handler = (request: { url: URL; body: unknown }) => Response | Promise<Response>;

/** A fetch that answers by `METHOD /path`, for callers that send requests in parallel. */
export function routedFetch(routes: Record<string, Handler>): { fetch: typeof fetch; seen: string[] } {
  const seen: string[] = [];
  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname}`;
    seen.push(key);
    const text = await request.text();
    const handler = routes[key];
    if (!handler) {
      return apiError(404, "not_found", "no such route: " + key);
    }
    return handler({ url, body: text ? JSON.parse(text) : undefined });
  };
  return { fetch: fetcher as typeof fetch, seen };
}
