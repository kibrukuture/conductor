import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { SecretStore } from "#src/runtime/toolbox/source-store.ts";
import { ConductorError, parseJson } from "#src/shared/core.ts";

const SIGN_IN_LIMIT_MS = 5 * 60_000;
const CALLBACK_PATH = "/signed-in";

/** What a service gives out at the sign-in. It stays in the keychain. */
const signInSchema = z.object({
  client: z.looseObject({ client_id: z.string(), client_secret: z.string().optional(), issuer: z.string().optional() }),
  tokens: z
    .looseObject({
      access_token: z.string(),
      token_type: z.string(),
      refresh_token: z.string().optional(),
      expires_in: z.number().optional(),
      scope: z.string().optional(),
      issuer: z.string().optional(),
    })
    .optional(),
});
type SignIn = z.infer<typeof signInSchema>;

const secretName = (source: string) => `sign-in:${source}`;

async function readSignIn(secrets: SecretStore, source: string): Promise<SignIn | null> {
  const signIn = signInSchema.safeParse(parseJson(await secrets.get(secretName(source))));
  return signIn.success ? signIn.data : null;
}

export async function hasSignIn(secrets: SecretStore, source: string): Promise<boolean> {
  return Boolean((await readSignIn(secrets, source))?.tokens);
}

interface SignInSpec {
  readonly secrets: SecretStore;
  readonly source: string;
  /** Where the browser comes back to. Only a sign-in that the owner started has one. */
  readonly returnUrl: string;
  readonly state: string;
  readonly openPage: (url: URL) => void;
}

/** Keeps and renews what the sign-in gave. The service's own page asks the owner; Conductor sees no password. */
function signInKeeper({ secrets, source, returnUrl, state, openPage }: SignInSpec): OAuthClientProvider {
  let codeVerifier = "";
  let discoveryState: OAuthDiscoveryState | undefined;
  const save = async (change: Partial<SignIn>): Promise<void> => {
    const signIn = signInSchema.parse({ ...(await readSignIn(secrets, source)), ...change });
    await secrets.set(secretName(source), JSON.stringify(signIn));
  };
  return {
    redirectUrl: returnUrl,
    clientMetadata: {
      client_name: "Conductor",
      redirect_uris: [returnUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => state,
    clientInformation: async () => (await readSignIn(secrets, source))?.client,
    saveClientInformation: (client) => save({ client: signInSchema.shape.client.parse(client) }),
    tokens: async () => (await readSignIn(secrets, source))?.tokens,
    saveTokens: (tokens) => save({ tokens: signInSchema.shape.tokens.parse(tokens) }),
    redirectToAuthorization: openPage,
    saveCodeVerifier: (text) => {
      codeVerifier = text;
    },
    codeVerifier: () => codeVerifier,
    // The code that comes back is only given to the service that was asked.
    saveDiscoveryState: (found) => {
      discoveryState = found;
    },
    discoveryState: () => discoveryState,
    invalidateCredentials: async (scope) => {
      if (scope === "all" || scope === "client") await secrets.delete(secretName(source));
      else if (scope === "tokens") await save({ tokens: undefined });
    },
  };
}

/** For a service the owner signed in to before. It renews by itself and never opens a page. */
export function savedSignIn(secrets: SecretStore, source: string): OAuthClientProvider {
  return signInKeeper({
    secrets,
    source,
    returnUrl: `http://127.0.0.1${CALLBACK_PATH}`,
    state: "",
    openPage: () => {
      throw new ConductorError("policy_denied", "the sign-in ran out");
    },
  });
}

export interface OpenSignIn {
  readonly provider: OAuthClientProvider;
  /** What the browser brought back once the owner agreed on the service's page. */
  readonly answer: Promise<URLSearchParams>;
  close(): void;
}

/** Waits on this machine for the browser to come back from the service's page. */
export async function openSignIn(
  secrets: SecretStore,
  source: string,
  openPage: (url: URL) => void,
): Promise<OpenSignIn> {
  // The way back is another one each time, so the service is told about it anew.
  await secrets.delete(secretName(source));
  const state = crypto.randomUUID();
  const answer = Promise.withResolvers<URLSearchParams>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname !== CALLBACK_PATH || searchParams.get("state") !== state) return new Response("", { status: 404 });
      const problem = searchParams.get("error_description") ?? searchParams.get("error");
      if (problem) answer.reject(new ConductorError("policy_denied", problem));
      else answer.resolve(searchParams);
      return pageReply(problem ? "That did not work. Conductor says why." : "Done. Go back to Conductor.");
    },
  });
  const timer = setTimeout(
    () => answer.reject(new ConductorError("conflict", "nobody finished the sign-in")),
    SIGN_IN_LIMIT_MS,
  );
  // The one who waits for it reports a failure.
  answer.promise.catch(() => undefined);
  return {
    provider: signInKeeper({
      secrets,
      source,
      returnUrl: `http://127.0.0.1:${server.port}${CALLBACK_PATH}`,
      state,
      openPage,
    }),
    answer: answer.promise,
    close: () => {
      clearTimeout(timer);
      answer.reject(new ConductorError("conflict", "the sign-in was stopped"));
      void server.stop();
    },
  };
}

function pageReply(text: string): Response {
  const body = `<!doctype html><meta charset="utf-8"><title>Conductor</title><body style="font:18px system-ui;margin:20vh auto;max-width:24em"><p>${text}</p>`;
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}
