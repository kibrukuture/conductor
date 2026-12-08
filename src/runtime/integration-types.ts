/** Option shapes shared by an integration, its config decoder and its client. */
export interface IntegrationContext {
  fetch?: typeof fetch;
  now?: () => number;
  baseUrl?: string;
}

export interface LinearOptions extends IntegrationContext {
  token: string;
  teamId?: string;
}

export interface SentryOptions extends IntegrationContext {
  token: string;
  org: string;
  project: string;
}

export interface SlackOptions extends IntegrationContext {
  token: string;
  channel: string;
  taskCreation?: boolean;
}

export interface NotionOptions extends IntegrationContext {
  token: string;
  databaseId: string;
  writeEnabled?: boolean;
}

export interface GitHubOptions extends IntegrationContext {
  token: string;
  owner: string;
  repo: string;
}
