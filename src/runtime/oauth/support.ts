

import { type OAuthResourceMetadata } from "#src/runtime/payloads.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface OAuthTokenSet {
  accessToken: string;
  tokenType: string;
  refreshToken?: string | undefined;
  expiresAt?: number | undefined;
  scope?: string | undefined;
}

export type ProtectedResourceMetadata = OAuthResourceMetadata;

export interface AuthorizationServerMetadata {
  issuer?: string | undefined;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string | undefined;
  scopes_supported?: string[] | undefined;
  code_challenge_methods_supported?: string[] | undefined;
}

export interface OAuthClientRegistration {
  clientId: string;
  clientSecret?: string | undefined;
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

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function randomVerifier(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function challengeFor(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

export function normalizeBase(url: string): string {
  return url.replace(/\/+$/, "");
}

export async function fetchJson(fetchImpl: typeof fetch, url: string, init: RequestInit = {}): Promise<unknown> {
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

export function formBody(fields: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, storedOAuth] of Object.entries(fields)) if (storedOAuth !== undefined) params.set(key, storedOAuth);
  return params.toString();
}

/** OAuth 2.1 for MCP: discovery, dynamic registration, PKCE, token refresh. */
