/**
 * What a credential looks like. One list for every reader: what may be
 * committed, and what may be shown in a log or told to an agent. A shape that
 * is added here is known everywhere.
 */
export interface SecretShape {
  readonly rule: string;
  readonly pattern: RegExp;
}

/** High-signal shapes only; a plain `password = ...` would flag every example. */
export const SECRET_SHAPES: readonly SecretShape[] = [
  { rule: "private-key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { rule: "aws-access-key", pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/ },
  { rule: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { rule: "github-pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { rule: "gitlab-token", pattern: /\bgl(?:pat|ptt|dt|rt|cbt|soat)-[A-Za-z0-9_-]{20,}/ },
  { rule: "slack-token", pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/ },
  { rule: "slack-app-token", pattern: /\bxapp-\d-[A-Za-z0-9-]{20,}/ },
  { rule: "slack-webhook", pattern: /\bhooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{16,}/ },
  { rule: "model-key", pattern: /\bsk-(?:[a-z0-9]+-)*[A-Za-z0-9_-]*[A-Za-z0-9]{20,}/ },
  { rule: "payment-key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { rule: "webhook-secret", pattern: /\bwhsec_[A-Za-z0-9+/=]{24,}/ },
  { rule: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}/ },
  { rule: "google-client-secret", pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}/ },
  { rule: "google-refresh-token", pattern: /\b1\/\/0[A-Za-z0-9_-]{30,}/ },
  { rule: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}/ },
  { rule: "pypi-token", pattern: /\bpypi-[A-Za-z0-9_-]{50,}/ },
  { rule: "hugging-face-token", pattern: /\bhf_[A-Za-z0-9]{30,}/ },
  { rule: "sendgrid-key", pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}/ },
  { rule: "twilio-key", pattern: /\bSK[0-9a-f]{32}\b/ },
  { rule: "linear-key", pattern: /\blin_(?:api|oauth)_[A-Za-z0-9]{30,}/ },
  { rule: "notion-key", pattern: /\b(?:ntn_|secret_)[A-Za-z0-9]{40,}/ },
  { rule: "sentry-token", pattern: /\bsntr[yu]s_[A-Za-z0-9+/=_-]{40,}/ },
  { rule: "digitalocean-token", pattern: /\bdo[opr]_v1_[a-f0-9]{64}\b/ },
  { rule: "fly-token", pattern: /\bFlyV1 fm\d_[A-Za-z0-9+/=_-]{40,}/ },
  { rule: "supabase-key", pattern: /\bsb(?:p|_secret)_[A-Za-z0-9_-]{20,}/ },
  { rule: "telegram-bot-token", pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/ },
  { rule: "age-key", pattern: /\bAGE-SECRET-KEY-1[0-9A-Z]{58}\b/ },
  { rule: "signed-token", pattern: /\beyJ[A-Za-z0-9_-]{16,}\.eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/ },
  {
    // The password is part of the address. `user:password@localhost` and `${NAME}` are examples, not secrets.
    rule: "address-with-password",
    pattern:
      /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]*:(?!(?:password|pass|postgres|secret|root|user|example|test|xxx+|\*+)@)[^\s:/@"'`${}<>]{8,}@(?!localhost|127\.0\.0\.1|\[::1\])[^\s"'`]+/i,
  },
];

/** The credentials in a text, by kind and place. The secret itself is never part of the answer. */
export function findSecrets(text: string): { readonly rule: string; readonly index: number }[] {
  return SECRET_SHAPES.flatMap(({ rule, pattern }) => {
    const match = pattern.exec(text);
    return match ? [{ rule, index: match.index }] : [];
  });
}

/** Short or cut-off forms, hidden in what is shown. Refusing a commit for one would stop ordinary work. */
const SHOWN_SHAPES: readonly RegExp[] = [
  ...SECRET_SHAPES.map(({ pattern }) => new RegExp(pattern.source, `${pattern.flags}g`)),
  /\bBearer\s+[A-Za-z0-9._-]+/g,
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{6,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{6,}\b/g,
];

/** The text with every credential replaced. */
export function withoutSecrets(text: string): string {
  return SHOWN_SHAPES.reduce((shown, pattern) => shown.replace(pattern, "[REDACTED]"), text);
}
