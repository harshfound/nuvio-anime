interface Env {
  ASSETS: { fetch(request: Request | string): Promise<Response> };
  BUNDLE_SIGNING_SECRET: string;
  BUNDLE_TTL_SECONDS?: string;
  PLAY_INTEGRITY_ENABLED?: string;
  OFFICIAL_PACKAGE_NAME?: string;
  OFFICIAL_CERT_SHA256?: string;
}

interface ManifestExtension {
  id: string;
  url: string;
  mirrors?: string[];
  logo?: string;
  logoPath?: string;
  logoMirrors?: string[];
  [key: string]: unknown;
}

interface ExtensionManifest {
  mirrorsUrl?: string;
  extensions: ManifestExtension[];
  [key: string]: unknown;
}

const SAFE_ID_RE = /^[a-z0-9._-]+$/i;

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isLikelyBotOrCli(request: Request): boolean {
  const ua = (request.headers.get("user-agent") || "").trim().toLowerCase();
  const clientHeader = (request.headers.get("x-vesper-client") || "").trim();
  if (clientHeader.startsWith("android/")) return false;
  if (!ua) return true;
  return /^(curl|wget|python-requests|httpie|scrapy|go-http-client|postmanruntime)\b/.test(ua);
}

/**
 * Placeholder for future Google Play Integrity verification.
 * Currently bypassed when PLAY_INTEGRITY_ENABLED !== "true" (development mode).
 */
async function verifyAppAttestation(request: Request, env: Env): Promise<{ ok: boolean; reason?: string }> {
  if (env.PLAY_INTEGRITY_ENABLED !== "true") {
    return { ok: true };
  }
  const token = request.headers.get("x-vesper-integrity")?.trim();
  if (!token) {
    return { ok: false, reason: "Missing Play Integrity token" };
  }
  // TODO(post-release): Verify Play Integrity token with Google API and check:
  // 1. appIntegrity.packageName === (env.OFFICIAL_PACKAGE_NAME || "com.vesper.app")
  // 2. appIntegrity.certificateSha256Digest includes env.OFFICIAL_CERT_SHA256
  return { ok: false, reason: "Play Integrity verifier not configured yet" };
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonError(405, "Method not allowed");
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    // Never expose raw internal asset paths
    if (pathname.startsWith("/_data")) {
      return jsonError(403, "Forbidden");
    }

    if (pathname === "/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          playIntegrityEnabled: env.PLAY_INTEGRITY_ENABLED === "true",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        },
      );
    }

    if (pathname.startsWith("/assets/")) {
      return env.ASSETS.fetch(request);
    }

    if (pathname === "/mirrors.json") {
      const assetReq = new Request(new URL("/_data/mirrors.json", url.origin), request);
      const res = await env.ASSETS.fetch(assetReq);
      if (!res.ok) return jsonError(404, "Mirrors not found");
      return new Response(res.body, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=300",
        },
      });
    }

    if (pathname === "/manifest.json") {
      if (isLikelyBotOrCli(request)) {
        return jsonError(403, "Client verification required");
      }
      const attestation = await verifyAppAttestation(request, env);
      if (!attestation.ok) {
        return jsonError(403, attestation.reason || "Attestation failed");
      }
      if (!env.BUNDLE_SIGNING_SECRET) {
        return jsonError(500, "Worker signing secret not configured");
      }

      const assetRes = await env.ASSETS.fetch(new Request(new URL("/_data/manifest.json", url.origin)));
      if (!assetRes.ok) return jsonError(500, "Manifest missing");

      const manifest = (await assetRes.json()) as ExtensionManifest;
      const ttl = Math.max(60, Number.parseInt(env.BUNDLE_TTL_SECONDS || "300", 10) || 300);
      const exp = Math.floor(Date.now() / 1000) + ttl;

      const signedExtensions = await Promise.all(
        manifest.extensions.map(async (extension) => {
          const sig = await hmacSha256Hex(env.BUNDLE_SIGNING_SECRET, `${extension.id}:${exp}`);
          const signedBundleUrl = `${url.origin}/bundle/${encodeURIComponent(extension.id)}.mjs?exp=${exp}&sig=${sig}`;
          const logoUrl = extension.logoPath ? `${url.origin}/${extension.logoPath.replace(/^\/+/, "")}` : extension.logo;
          return {
            ...extension,
            url: signedBundleUrl,
            mirrors: [],
            ...(logoUrl ? { logo: logoUrl, logoMirrors: [] } : {}),
          };
        }),
      );

      const outManifest: ExtensionManifest = {
        ...manifest,
        mirrorsUrl: `${url.origin}/mirrors.json`,
        extensions: signedExtensions,
      };

      return new Response(JSON.stringify(outManifest), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    const bundleMatch = pathname.match(/^\/bundle\/([^/]+)\.mjs$/);
    if (bundleMatch) {
      if (isLikelyBotOrCli(request)) {
        return jsonError(403, "Client verification required");
      }
      if (!env.BUNDLE_SIGNING_SECRET) {
        return jsonError(500, "Worker signing secret not configured");
      }

      const extensionId = decodeURIComponent(bundleMatch[1]);
      if (!SAFE_ID_RE.test(extensionId)) {
        return jsonError(400, "Invalid extension id");
      }

      const expStr = url.searchParams.get("exp") || "";
      const sig = (url.searchParams.get("sig") || "").toLowerCase();
      const exp = Number.parseInt(expStr, 10);
      if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
        return jsonError(403, "Signed bundle URL expired");
      }

      const expectedSig = await hmacSha256Hex(env.BUNDLE_SIGNING_SECRET, `${extensionId}:${exp}`);
      if (!timingSafeEqualHex(sig, expectedSig)) {
        return jsonError(403, "Invalid bundle signature");
      }

      const assetRes = await env.ASSETS.fetch(new Request(new URL(`/_data/dist/${extensionId}.mjs`, url.origin)));
      if (!assetRes.ok) {
        return jsonError(404, "Bundle not found");
      }

      return new Response(assetRes.body, {
        status: 200,
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    return jsonError(404, "Not found");
  },
};
