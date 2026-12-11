import type { Database } from "bun:sqlite";
import { audit } from "#src/engine/domain.ts";
import { OAuthClient, type OAuthSession } from "#src/runtime/oauth.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { t3Transport } from "#src/shared/config.ts";
import { ConductorError, isRecord, rows as rowsOf } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";

interface PendingLogin {
  url: string;
  code: string;
  expiresAt: string;
  done: Promise<void>;
}

export interface T3LoginInput {
  mcpUrl: string;
  /** Test seam: builds the client with the URL capture callback. */
  oauth?: (capture: (url: string) => void) => OAuthSession;
  mintCode?: () => { code: string; expiresAt: string };
  timeoutMs?: number;
  /** Runs once the credential is stored, before the pending login clears. */
  onSuccess?: () => void;
}

export interface T3LoginResult {
  url: string;
  code: string;
  expiresAt: string;
  alreadyRunning: boolean;
}

/** The engine state automatic reauthorization reads. */
export interface SessionAuthHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
  readonly ownerId: string;
  readonly reauthOAuth?: (capture: (url: string) => void) => OAuthSession;
  readonly reauthMintCode?: () => { code: string; expiresAt: string };
}

export class SessionAuth {
  private pendingLogin: PendingLogin | null = null;

  private readonly host: SessionAuthHost;

  constructor(host: SessionAuthHost) {
    this.host = host;
  }

  /** The in-flight login, read through a method so a guard cannot narrow it. */
  private currentLogin(): PendingLogin | null {
    return this.pendingLogin;
  }

  /**
   * Reconnects without a human command: starts the consent flow, waits for it,
   * then releases the steps that were blocked only because of the credential.
   */
  async autoReauthorize(sessionId: string): Promise<boolean> {
    const mcpUrl = this.host.config.runtime.t3code?.mcpUrl;
    if (!mcpUrl || t3Transport(this.host.config) !== "mcp" || this.pendingLogin) return false;
    try {
      await this.startT3Login({
        mcpUrl,
        oauth: this.host.reauthOAuth,
        mintCode: this.host.reauthMintCode,
        timeoutMs: 15_000,
        onSuccess: () => {
          const released = this.clearReauthBlocks(sessionId, this.host.now);
          this.host.logger.info("reauthorized", { sessionId, releasedPlans: released });
        },
      });
    } catch (error) {
      this.host.logger.warn("automatic reauthorization could not start", { error: String(error) });
      return false;
    }
    // Wait for the callback, but no longer than the configured budget: on a
    // timeout the approval stays pending and the login keeps running.
    const login = this.currentLogin();
    if (!login) return false;
    const timeoutMs = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), this.host.config.auth.reauthTimeoutMs),
    );
    const outcome = await Promise.race([login.done.then(() => "done" as const), timeoutMs]);
    return outcome === "done";
  }

  clearReauthBlocks(sessionId: string, now = this.host.now): number {
    const plans = rowsOf<{
      id: string;
    }>(this.host.db.query("SELECT id FROM plans WHERE session_id = ? AND status = 'blocked'").all(sessionId));
    for (const plan of plans) {
      this.host.db
        .query(
          `UPDATE steps SET status = 'ready',
             max_attempts = CASE WHEN attempt_count >= max_attempts THEN attempt_count + 1 ELSE max_attempts END,
             updated_at = ?
           WHERE plan_id = ? AND status = 'blocked'`,
        )
        .run(now, plan.id);
      this.host.db
        .query("UPDATE plans SET status = 'active', updated_at = ? WHERE id = ? AND status = 'blocked'")
        .run(now, plan.id);
      audit(this.host.db, now, "system", "plan.recovered_after_reauth", "plan", plan.id);
    }
    return plans.length;
  }

  /**
   * Starts a T3 consent flow and returns the link plus a sign-in code, so a
   * human can connect by hand from the chat. Only one login runs at a time.
   */
  async startT3Login(input: {
    mcpUrl: string;
    /** Test seam: builds the client with the URL capture callback. */
    oauth?: ((capture: (url: string) => void) => OAuthSession) | undefined;
    mintCode?: (() => { code: string; expiresAt: string }) | undefined;
    timeoutMs?: number | undefined;
    /** Runs once the credential is stored, before the pending login clears. */
    onSuccess?: (() => void) | undefined;
  }): Promise<{ url: string; code: string; expiresAt: string; alreadyRunning: boolean }> {
    if (this.pendingLogin) return { ...this.pendingLogin, alreadyRunning: true };
    let capture: (url: string) => void = () => {};
    const urlPromise = new Promise<string>((resolve) => {
      capture = (url) => {
        resolve(url);
      };
    });
    const oauth = input.oauth
      ? input.oauth(capture)
      : new OAuthClient(input.mcpUrl, {
          callbackTimeoutMs: this.host.config.auth.reauthTimeoutMs,
          openUrl: (url) => {
            capture(url);
            Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
          },
        });
    const done = oauth
      .login()
      .then(() => {
        audit(this.host.db, this.host.now, "system", "session.reauthorized", "session", this.host.ownerId);
        input.onSuccess?.();
      })
      .catch((error) => {
        audit(
          this.host.db,
          this.host.now,
          "system",
          "session.reauthorization_failed",
          "session",
          this.host.ownerId,
          undefined,
          {
            error: String(error).slice(0, 300),
          },
        );
      })
      .finally(() => {
        this.pendingLogin = null;
      });
    const url = await Promise.race([
      urlPromise,
      // If the login ends (or fails) before it ever surfaced a URL, fail fast.
      done.then(() => {
        throw new ConductorError("internal", "the login ended before it produced a URL");
      }),
      new Promise<string>((_, reject) =>
        setTimeout(
          () => reject(new ConductorError("internal", "the login did not produce a URL")),
          input.timeoutMs ?? 10_000,
        ),
      ),
    ]);
    const minted = input.mintCode ? input.mintCode() : mintPairingCode();
    this.pendingLogin = { url, code: minted.code, expiresAt: minted.expiresAt, done };
    return { url, code: minted.code, expiresAt: minted.expiresAt, alreadyRunning: false };
  }
}

/** A one-time T3 sign-in code, minted by the local CLI when it exists. */
export function mintPairingCode(): { code: string; expiresAt: string } {
  try {
    const spawn = Bun.spawnSync(
      [
        "t3",
        "auth",
        "pairing",
        "create",
        "--ttl",
        "30m",
        "--label",
        "conductor-login",
        "--json",
        "--log-level",
        "none",
      ],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
    );
    if (spawn.exitCode !== 0) return { code: "", expiresAt: "" };
    const parsed: unknown = JSON.parse(spawn.stdout.toString());
    const minted = isRecord(parsed) ? parsed : {};
    return {
      code: typeof minted["credential"] === "string" ? minted["credential"] : "",
      expiresAt: typeof minted["expiresAt"] === "string" ? minted["expiresAt"] : "",
    };
  } catch {
    return { code: "", expiresAt: "" };
  }
}
