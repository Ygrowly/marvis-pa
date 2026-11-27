/** Shared tool plugin configuration after defaults. */
export interface ToolOptions {
  /** Directory for `notes.jsonl` and `tool-audit.jsonl`. */
  readonly dataDir: string;
  /** `file_read` refuses paths outside this root. */
  readonly workspaceRoot: string;
  /** Search endpoint for `web_search`; overridable for tests and self-hosting. */
  readonly webSearchEndpoint: string;
  /** Injected in tests; production uses the global fetch. */
  readonly fetchImpl: typeof fetch;
}
