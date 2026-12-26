import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export const accounts = "https://relay.elevenex.app";
export type Provider = "google" | "github";
const opaque = /^[\w-]{43}$/;

export class AccessDenied extends Error {}

export async function deviceRequest(
  path: "start" | "finish" | "redeem" | "logout" | "directory" | "join",
  body: object,
  signal: AbortSignal,
  credential?: string,
  origin = accounts,
) {
  const response = await fetch(origin + "/devices/" + path, {
    method: "POST",
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    headers: credential ? { Authorization: "Bearer " + credential } : {},
  });
  if (path === "directory" && response.status === 401) return { revoked: true };
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (path === "join" && (response.status === 401 || response.status === 403)) throw new AccessDenied();
    throw Error("Account unavailable");
  }
  const result: unknown = await response.json();
  if (!result || typeof result !== "object")
    throw Error("Invalid account response");
  return result;
}

/** Desktop requires proof of a redirect back to this app. A headless host
 * instead supplies its own private verifier while polling for completion. */
export async function enroll(
  provider: Provider,
  signal: AbortSignal,
  open?: (url: string) => Promise<void>,
  origin = accounts,
): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(secret).digest("base64url");
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  let id = "",
    port = 0;
  const finish = async (code?: string) => {
    const result = await deviceRequest(
      "finish",
      { id, secret, code },
      lifetime,
      undefined,
      origin,
    );
    return "state" in result && result.state === "ok";
  };
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    if (!req.url?.startsWith("/complete?")) {
      res.writeHead(404).end();
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    const code = url.searchParams.get("code") ?? "";
    if (
      !id ||
      req.method !== "GET" ||
      req.headers.host !== "127.0.0.1:" + port ||
      url.pathname !== "/complete" ||
      url.searchParams.get("id") !== id ||
      !opaque.test(code)
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      if (!(await finish(code))) throw Error();
      res
        .writeHead(200, {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        })
        .end(
          '<!doctype html><meta name="color-scheme" content="light dark"><title>Elevenex</title><h1>Signed in</h1><p>Return to Elevenex. You can close this tab.</p>',
          () => server.emit("signed-in"),
        );
    } catch {
      res.writeHead(403).end("Sign-in expired. Try again from Elevenex.");
    }
  });
  try {
    if (open) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening", { signal: lifetime });
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No callback");
      port = address.port;
    }
    const result = await deviceRequest(
      "start",
      { name: hostname().slice(0, 64) || "Computer", challenge, port },
      lifetime,
      undefined,
      origin,
    );
    if (
      !("id" in result) ||
      typeof result.id !== "string" ||
      !opaque.test(result.id)
    )
      throw Error("Invalid sign-in");
    id = result.id;
    const url = origin + "/auth/" + provider + "?device=" + id;
    if (open) {
      const done = once(server, "signed-in", { signal: lifetime });
      await Promise.all([done, open(url)]);
    } else {
      if (!process.stdout.isTTY)
        throw Error("Sign in from an interactive terminal first.");
      console.log(
        "Sign in on a trusted browser to add this server. Do not share this one-time URL.\n" +
          url,
      );
      do {
        await delay(2000, undefined, { signal: lifetime });
      } while (!(await finish()));
    }
    return secret;
  } finally {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
  }
}
