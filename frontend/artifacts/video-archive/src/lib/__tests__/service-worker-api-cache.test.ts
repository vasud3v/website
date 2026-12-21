import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const workerSource = readFileSync(new URL("../../../public/sw.js", import.meta.url), "utf8");
const API_TTL_MS = 15 * 60_000;

function bootWorker(fetchImpl: typeof fetch, now = Date.now(), existingCacheNames: string[] = []) {
  background.length = 0;
  const listeners = new Map<string, (event: any) => void>();
  const entries = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (request: Request) => entries.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      entries.set(request.url, response.clone());
    }),
    delete: vi.fn(async (request: Request) => entries.delete(request.url)),
    keys: vi.fn(async () => []),
  };
  const deletedCacheNames: string[] = [];
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => existingCacheNames),
    delete: vi.fn(async (name: string) => {
      deletedCacheNames.push(name);
      return true;
    }),
  };
  const self = {
    addEventListener: (name: string, listener: (event: any) => void) => listeners.set(name, listener),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => undefined) },
    location: { origin: "https://vault.test" },
  };
  class TestDate extends Date {
    static now() {
      return now;
    }
  }

  runInNewContext(workerSource, {
    self,
    caches,
    fetch: fetchImpl,
    URL,
    Request,
    Response,
    Headers,
    AbortController,
    setTimeout,
    clearTimeout,
    Date: TestDate,
    console,
  });

  return { fetchHandler: listeners.get("fetch")!, listeners, caches, cache, entries, deletedCacheNames };
}

const background: Promise<unknown>[] = [];

function dispatchFetch(fetchHandler: (event: any) => void, request: Request) {
  let responsePromise: Promise<Response> | undefined;
  fetchHandler({
    request,
    respondWith: (response: Promise<Response>) => {
      responsePromise = response;
    },
    // Real FetchEvents always expose waitUntil; SWR hands it the background
    // revalidation promise. Collect them so tests can await the refresh.
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
  });
  return responsePromise;
}

async function flushBackground() {
  while (background.length) {
    await background.shift();
  }
}

describe("service-worker API cache privacy and freshness", () => {
  it("bypasses the shared cache for bearer-authenticated JSON requests", () => {
    const fetchImpl = vi.fn(async () => new Response("private"));
    const { fetchHandler, caches } = bootWorker(fetchImpl);
    const request = new Request("https://vault.test/api/recordings/recommendations", {
      headers: { accept: "application/json", authorization: "Bearer test-session-token" },
    });

    expect(dispatchFetch(fetchHandler, request)).toBeUndefined();
    expect(caches.open).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("bypasses user and admin API paths even without an Authorization header", () => {
    const fetchImpl = vi.fn(async () => new Response("private"));
    const { fetchHandler, caches } = bootWorker(fetchImpl);

    for (const path of ["/api/user/collections", "/api/admin/settings"]) {
      const request = new Request(`https://vault.test${path}`, {
        headers: { accept: "application/json" },
      });
      expect(dispatchFetch(fetchHandler, request)).toBeUndefined();
    }

    expect(caches.open).not.toHaveBeenCalled();
  });

  it("caches public JSON GET requests on the first (cache-miss) fetch", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("public", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { fetchHandler, cache } = bootWorker(fetchImpl);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });

    const responsePromise = dispatchFetch(fetchHandler, request);
    expect(responsePromise).toBeDefined();
    const response = await responsePromise!;
    await flushBackground();

    expect(response.status).toBe(200);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("serves a fresh cache entry immediately without waiting on the network", async () => {
    const now = Date.now();
    const fetchImpl = vi.fn(async () =>
      new Response("revalidated", { headers: { "content-type": "application/json" } }),
    );
    const { fetchHandler, entries } = bootWorker(fetchImpl, now);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });
    entries.set(
      request.url,
      new Response("cached", {
        headers: { "content-type": "application/json", "sw-cached-at": String(now - 1_000) },
      }),
    );

    const response = await dispatchFetch(fetchHandler, request)!;
    // Answered from disk while the refresh runs in the background.
    expect(await response.text()).toBe("cached");
    await flushBackground();
    expect(entries.get(request.url)).toBeDefined();
  });

  it("does not cache responses marked private or no-store", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("private", {
        status: 200,
        headers: { "cache-control": "private, no-store" },
      }),
    );
    const { fetchHandler, cache } = bootWorker(fetchImpl);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });

    const responsePromise = dispatchFetch(fetchHandler, request);
    await responsePromise!;
    await Promise.resolve();

    expect(cache.put).not.toHaveBeenCalled();
  });

  it("purges an old public snapshot when the server later marks the response private", async () => {
    const now = Date.now();
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response("public", { headers: { "cache-control": "public" } });
      }
      if (call === 2) {
        return new Response("private", { headers: { "cache-control": "private, no-store" } });
      }
      throw new TypeError("offline");
    });
    const { fetchHandler, cache, entries } = bootWorker(fetchImpl, now);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });

    await dispatchFetch(fetchHandler, request)!;
    await flushBackground();
    expect(entries.has(request.url)).toBe(true);

    // Age the snapshot past the SWR window so the next request revalidates
    // against the network (a fresh entry would be served from disk).
    entries.set(
      request.url,
      new Response("public", {
        headers: { "cache-control": "public", "sw-cached-at": String(now - API_TTL_MS - 1) },
      }),
    );

    const privateResponse = await dispatchFetch(fetchHandler, request)!;
    expect(await privateResponse.text()).toBe("private");
    expect(cache.delete).toHaveBeenCalledWith(request);
    expect(entries.has(request.url)).toBe(false);

    const offlineResponse = await dispatchFetch(fetchHandler, request)!;
    expect(offlineResponse.status).toBe(503);
  });

  it("does not cache responses that require revalidation", async () => {
    for (const cacheControl of ["no-cache", "must-revalidate", "public, max-age=0"]) {
      const fetchImpl = vi.fn(async () =>
        new Response("must-revalidate", { headers: { "cache-control": cacheControl } }),
      );
      const { fetchHandler, cache } = bootWorker(fetchImpl);
      const request = new Request("https://vault.test/api/recordings", {
        headers: { accept: "application/json" },
      });
      await dispatchFetch(fetchHandler, request)!;
      await Promise.resolve();
      expect(cache.put).not.toHaveBeenCalled();
    }
  });

  it("serves a fresh cached public response while offline", async () => {
    const now = Date.now();
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("offline");
    });
    const { fetchHandler, entries } = bootWorker(fetchImpl, now);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });
    entries.set(
      request.url,
      new Response("fresh", { headers: { "sw-cached-at": String(now - 1_000) } }),
    );

    const responsePromise = dispatchFetch(fetchHandler, request);
    const response = await responsePromise!;

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("fresh");
  });

  it("purges old API cache generations on activation but keeps the current caches", async () => {
    const fetchImpl = vi.fn(async () => new Response("unused"));
    const { listeners, deletedCacheNames } = bootWorker(fetchImpl, Date.now(), [
      "vault-api-v1",
      "vault-api-v2",
      "vault-api-v3",
      "vault-images-v6",
      "vault-images-v7",
    ]);
    let activationPromise: Promise<void> | undefined;
    listeners.get("activate")!({
      waitUntil: (promise: Promise<void>) => {
        activationPromise = promise;
      },
    });
    await activationPromise!;

    expect(deletedCacheNames).toContain("vault-api-v1");
    expect(deletedCacheNames).toContain("vault-api-v2");
    expect(deletedCacheNames).toContain("vault-images-v6");
    expect(deletedCacheNames).not.toContain("vault-api-v3");
    expect(deletedCacheNames).not.toContain("vault-images-v7");
  });

  it("serves an expired snapshot rather than an error when the network fails", async () => {
    const now = Date.now();
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("offline");
    });
    const { fetchHandler, entries } = bootWorker(fetchImpl, now);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });
    entries.set(
      request.url,
      new Response("stale", { headers: { "sw-cached-at": String(now - API_TTL_MS - 1) } }),
    );

    const responsePromise = dispatchFetch(fetchHandler, request);
    const response = await responsePromise!;

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("stale");
  });

  it("rejects and discards an untagged legacy snapshot when offline", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("offline");
    });
    const { fetchHandler, cache, entries } = bootWorker(fetchImpl);
    const request = new Request("https://vault.test/api/recordings", {
      headers: { accept: "application/json" },
    });
    entries.set(request.url, new Response("legacy"));

    const response = await dispatchFetch(fetchHandler, request)!;

    expect(response.status).toBe(503);
    expect(cache.delete).toHaveBeenCalledTimes(1);
    expect(entries.has(request.url)).toBe(false);
  });
});
