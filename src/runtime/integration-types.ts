/** Option shapes shared by an integration, its config decoder and its client. */
export interface IntegrationContext {
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  baseUrl?: string | undefined;
}

export interface LinearOptions extends IntegrationContext {
  token: string;
  teamId?: string | undefined;
}

export interface SentryOptions extends IntegrationContext {
  token: string;
  org: string;
  project: string;
}

export interface SlackOptions extends IntegrationContext {
  token: string;
  channel: string;
  taskCreation?: boolean | undefined;
}

export interface NotionOptions extends IntegrationContext {
  token: string;
  databaseId: string;
  writeEnabled?: boolean | undefined;
}

export interface GitHubOptions extends IntegrationContext {
  token: string;
  owner: string;
  repo: string;
}
