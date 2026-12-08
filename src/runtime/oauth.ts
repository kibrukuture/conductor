import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  decodeRegistration,
  decodeResourceMetadata,
  decodeServerMetadata,
  decodeToken,
  type OAuthResourceMetadata,
} from "#src/runtime/payloads.ts";
import { ConductorError, hashString, parseJson } from "#src/shared/core.ts";

export interface OAuthTokenSet {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
}

export type ProtectedResourceMetadata = OAuthResourceMetadata;

export interface AuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export interface OAuthClientRegistration {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

export interface StoredOAuth {
  resource: string;
  authorizationServer: string;
  registration?: OAuthClientRegistration;
  token?: OAuthTokenSet;
}

/** The slice of an OAuth client the reauthorization seam needs, so a double is typed. */
export interface OAuthSession {
  login(): Promise<OAuthTokenSet>;
  load(): StoredOAuth | null;
  save(stored: StoredOAuth): void;
}

export interface OAuthOptions {
  fetch?: typeof fetch;
  storageDir?: string;
  now?: () => number;
  openUrl?: (url: string) => void | Promise<void>;
  callbackTimeoutMs?: number;
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function randomVerifier(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function challengeFor(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

function normalizeBase(url: string): string {
  return url.replace(/\/+$/, "");
}

async function fetchJson(fetchImpl: typeof fetch, url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetchImpl(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new ConductorError("internal", `OAuth request to ${url} failed: ${response.status}`, {
      body: text.slice(0, 2000),
    });
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new ConductorError("internal", `OAuth endpoint ${url} did not return JSON`);
  }
}

function formBody(fields: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, storedOAuth] of Object.entries(fields)) if (storedOAuth !== undefined) params.set(key, storedOAuth);
  return params.toString();
}

/** OAuth 2.1 for MCP: discovery, dynamic registration, PKCE, token refresh. */
export class OAuthClient {
  private fetchImpl: typeof fetch;
  private storageDir: string;
  private now: () => number;
  private openUrl: (url: string) => void | Promise<void>;
  private callbackTimeoutMs: number;
  private resource: string;
  private stored: StoredOAuth | null = null;

  constructor(resource: string, options: OAuthOptions = {}) {
    this.resource = normalizeBase(resource);
    this.fetchImpl = options.fetch ?? fetch;
    this.storageDir = options.storageDir ?? join(process.env.HOME ?? ".", ".conductor", "oauth");
    this.now = options.now ?? (() => Date.now());
    this.openUrl =
      options.openUrl ??
      ((url) => {
        console.error(`Open this URL to authorize Conductor:\n${url}`);
      });
    this.callbackTimeoutMs = options.callbackTimeoutMs ?? 5 * 60_000;
  }

  private storagePath(): string {
    return join(this.storageDir, `${hashString(this.resource)}.json`);
  }

  load(): StoredOAuth | null {
    // No in-memory cache: another process (a login) may rewrite the token while
    // this one runs, and a long-lived daemon must see the new credential.
    const path = this.storagePath();
    if (!existsSync(path)) {
      this.stored = null;
      return null;
    }
    this.stored = parseJson<StoredOAuth | null>(readFileSync(path, "utf8"), null);
    return this.stored;
  }

  save(storedOAuth: StoredOAuth): void {
    mkdirSync(dirname(this.storagePath()), { recursive: true });
    const path = this.storagePath();
    writeFileSync(path, JSON.stringify(storedOAuth, null, 2));
    chmodSync(path, 0o600);
    this.stored = storedOAuth;
  }

  async discover(): Promise<{ resource: ProtectedResourceMetadata; server: AuthorizationServerMetadata }> {
    const origin = new URL(this.resource).origin;
    let resourceMetadata: ProtectedResourceMetadata | null = null;
    const resourceUrl = `${origin}/.well-known/oauth-protected-resource`;
    try {
      resourceMetadata = decodeResourceMetadata(await fetchJson(this.fetchImpl, resourceUrl));
    } catch {
      resourceMetadata = null;
    }
    const authorizationServer = resourceMetadata?.authorization_servers?.[0] ?? origin;
    const asUrl = normalizeBase(authorizationServer);
    let server: AuthorizationServerMetadata | null = null;
    for (const candidate of [
      `${asUrl}/.well-known/oauth-authorization-server`,
      `${asUrl}/.well-known/openid-configuration`,
    ]) {
      try {
        server = decodeServerMetadata(await fetchJson(this.fetchImpl, candidate));
        break;
      } catch {
        server = null;
      }
    }
    if (!server) {
      throw new ConductorError("internal", `could not discover OAuth metadata for ${this.resource}`);
    }
    if (!server.authorization_endpoint || !server.token_endpoint) {
      throw new ConductorError("internal", "OAuth server metadata is missing endpoints");
    }
    return {
      resource: resourceMetadata ?? { resource: this.resource },
      server,
    };
  }

  async register(server: AuthorizationServerMetadata, redirectUri: string): Promise<OAuthClientRegistration> {
    if (!server.registration_endpoint) {
      throw new ConductorError(
        "invalid_input",
        "the authorization server has no dynamic registration endpoint; set a pre-registered client id",
      );
    }
    const body = decodeRegistration(
      await fetchJson(this.fetchImpl, server.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Conductor",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: server.scopes_supported?.join(" "),
        }),
      }),
    );
    if (!body.client_id) throw new ConductorError("internal", "registration returned no client_id");
    return {
      clientId: body.client_id,
      ...(body.client_secret ? { clientSecret: body.client_secret } : {}),
      redirectUri,
    };
  }

  private async exchange(
    server: AuthorizationServerMetadata,
    registration: OAuthClientRegistration,
    params: Record<string, string | undefined>,
  ): Promise<OAuthTokenSet> {
    const body = decodeToken(
      await fetchJson(this.fetchImpl, server.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: formBody({
          client_id: registration.clientId,
          client_secret: registration.clientSecret,
          resource: this.resource,
          ...params,
        }),
      }),
    );
    if (!body.access_token) throw new ConductorError("internal", "token endpoint returned no access_token");
    return {
      accessToken: body.access_token,
      tokenType: body.token_type ?? "Bearer",
      refreshToken: body.refresh_token,
      expiresAt: body.expires_in ? this.now() + Number(body.expires_in) * 1000 : undefined,
      scope: body.scope,
    };
  }

  /** Runs the authorization code flow with PKCE and a loopback callback. */
  async login(): Promise<OAuthTokenSet> {
    const { server } = await this.discover();

    let code: string | null = null;
    let stateSeen: string | null = null;
    let resolveCode: (() => void) | null = null;
    const received = new Promise<void>((resolve) => {
      resolveCode = resolve;
    });
    const callback = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        if (url.pathname !== "/callback") return new Response("not found", { status: 404 });
        code = url.searchParams.get("code");
        stateSeen = url.searchParams.get("state");
        resolveCode?.();
        return new Response("Conductor is authorized. You can close this window.", {
          headers: { "content-type": "text/plain" },
        });
      },
    });

    try {
      const redirectUri = `http://127.0.0.1:${callback.port}/callback`;
      const registration = await this.register(server, redirectUri);
      const verifier = randomVerifier();
      const state = randomVerifier();
      const authorize = new URL(server.authorization_endpoint);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", registration.clientId);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("code_challenge", challengeFor(verifier));
      authorize.searchParams.set("code_challenge_method", "S256");
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("resource", this.resource);
      if (server.scopes_supported?.length) authorize.searchParams.set("scope", server.scopes_supported.join(" "));
      await this.openUrl(authorize.toString());

      await Promise.race([
        received,
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new ConductorError("internal", "authorization timed out")), this.callbackTimeoutMs),
        ),
      ]);
      if (stateSeen !== state) throw new ConductorError("policy_denied", "OAuth state mismatch");
      if (!code) throw new ConductorError("internal", "no authorization code returned");

      const token = await this.exchange(server, registration, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      this.save({
        resource: this.resource,
        authorizationServer: server.issuer ?? new URL(server.token_endpoint).origin,
        registration,
        token,
      });
      return token;
    } finally {
      void callback.stop(true);
    }
  }

  /** Returns a usable access token, refreshing it when it is close to expiry. */
  async accessToken(): Promise<string> {
    const stored = this.load();
    if (!stored?.token)
      throw new ConductorError("approval_required", `not logged in to ${this.resource}; run: conductor t3 login`);
    const token = stored.token;
    if (!token.expiresAt || token.expiresAt - this.now() > 60_000) return token.accessToken;
    if (!token.refreshToken)
      throw new ConductorError("approval_required", "access token expired; run: conductor t3 login");
    const { server } = await this.discover();
    if (!stored.registration)
      throw new ConductorError("approval_required", "missing registration; run: conductor t3 login");
    const refreshed = await this.exchange(server, stored.registration, {
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
    });
    this.save({ ...stored, token: { ...refreshed, refreshToken: refreshed.refreshToken ?? token.refreshToken } });
    return refreshed.accessToken;
  }

  /**
   * Refreshes regardless of the expiry window, for the case where the server
   * rejects a token it still considers unexpired. Returns null when there is
   * nothing to refresh with; a rejected refresh token throws.
   */
  async forceRefresh(): Promise<string | null> {
    const stored = this.load();
    const refreshToken = stored?.token?.refreshToken;
    if (!stored?.registration || !refreshToken) return null;
    const { server } = await this.discover();
    const refreshed = await this.exchange(server, stored.registration, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    this.save({ ...stored, token: { ...refreshed, refreshToken: refreshed.refreshToken ?? refreshToken } });
    return refreshed.accessToken;
  }
}
