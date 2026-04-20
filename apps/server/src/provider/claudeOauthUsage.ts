/**
 * Reads Claude Code OAuth credentials from the local filesystem and fetches
 * the real-time usage snapshot from the Anthropic OAuth usage endpoint.
 *
 * Mirrors the approach used by `claude-hud`: the Claude Code CLI stores OAuth
 * credentials in `~/.claude/.credentials.json`, and the `/api/oauth/usage`
 * endpoint returns the authoritative 5-hour / 7-day rolling utilisation
 * without requiring an active SDK turn.
 */
import { Data, Effect } from "effect";

const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_USER_AGENT = "claude-code/2.1";
const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
const CLAUDE_OAUTH_FETCH_TIMEOUT_MS = 15_000;

export class ClaudeOauthUsageError extends Data.TaggedError("ClaudeOauthUsageError")<{
  readonly reason:
    | "credentials-missing"
    | "credentials-invalid"
    | "token-missing"
    | "http-error"
    | "network-error"
    | "parse-error";
  readonly message: string;
  readonly status?: number;
}> {}

interface ClaudeCredentialsFile {
  readonly claudeAiOauth?: {
    readonly accessToken?: unknown;
    readonly refreshToken?: unknown;
    readonly expiresAt?: unknown;
  };
}

export interface ClaudeOauthUsageEnv {
  readonly homeDir?: string;
  readonly claudeConfigDir?: string;
}

function resolveCredentialsPath(env: ClaudeOauthUsageEnv): string {
  const base =
    (env.claudeConfigDir && env.claudeConfigDir.length > 0 ? env.claudeConfigDir : undefined) ??
    (env.homeDir && env.homeDir.length > 0 ? `${env.homeDir}/.claude` : ".claude");
  return `${base.replace(/[\\/]+$/, "")}/.credentials.json`;
}

function readEnvFromProcess(): ClaudeOauthUsageEnv {
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const homeDir = env.HOME ?? env.USERPROFILE;
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR;
  return {
    ...(homeDir ? { homeDir } : {}),
    ...(claudeConfigDir ? { claudeConfigDir } : {}),
  };
}

export const readClaudeOauthAccessToken = (
  env: ClaudeOauthUsageEnv = readEnvFromProcess(),
): Effect.Effect<string, ClaudeOauthUsageError> =>
  Effect.gen(function* () {
    const path = resolveCredentialsPath(env);
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const raw = yield* Effect.tryPromise({
      try: () => fs.readFile(path, "utf8"),
      catch: (cause) => {
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") {
          return new ClaudeOauthUsageError({
            reason: "credentials-missing",
            message: `Claude credentials file not found at ${path}.`,
          });
        }
        return new ClaudeOauthUsageError({
          reason: "credentials-invalid",
          message: `Failed to read Claude credentials at ${path}: ${String(cause)}`,
        });
      },
    });

    const parsed = yield* Effect.try({
      try: () => JSON.parse(raw) as ClaudeCredentialsFile,
      catch: (cause) =>
        new ClaudeOauthUsageError({
          reason: "credentials-invalid",
          message: `Claude credentials at ${path} are not valid JSON: ${String(cause)}`,
        }),
    });

    const accessToken = parsed?.claudeAiOauth?.accessToken;
    if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
      return yield* new ClaudeOauthUsageError({
        reason: "token-missing",
        message: `Claude credentials at ${path} do not contain an OAuth access token.`,
      });
    }

    return accessToken;
  });

export const fetchClaudeOauthUsage = (
  accessToken: string,
  signal?: AbortSignal,
): Effect.Effect<unknown, ClaudeOauthUsageError> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLAUDE_OAUTH_FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const work = Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(CLAUDE_OAUTH_USAGE_URL, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "User-Agent": CLAUDE_OAUTH_USER_AGENT,
            "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
            Accept: "application/json",
          },
          signal: controller.signal,
        }),
      catch: (cause) =>
        new ClaudeOauthUsageError({
          reason: "network-error",
          message: `Claude OAuth usage request failed: ${String(cause)}`,
        }),
    });

    if (!response.ok) {
      const body = yield* Effect.promise(() => response.text().catch(() => ""));
      return yield* new ClaudeOauthUsageError({
        reason: "http-error",
        status: response.status,
        message: `Claude OAuth usage endpoint returned ${response.status}: ${body.slice(0, 200)}`,
      });
    }

    const json = yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: (cause) =>
        new ClaudeOauthUsageError({
          reason: "parse-error",
          message: `Failed to parse Claude OAuth usage response JSON: ${String(cause)}`,
        }),
    });

    return json;
  });

  return work.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      }),
    ),
  );
};

/**
 * Default fetcher used by the Claude adapter's usage poller.
 * Returns the raw OAuth usage snapshot (the server's
 * `normalizeProviderUsageSnapshot` handles the shape).
 */
export const defaultClaudeOauthUsageFetcher = (): Effect.Effect<
  unknown,
  ClaudeOauthUsageError
> =>
  Effect.gen(function* () {
    const token = yield* readClaudeOauthAccessToken();
    return yield* fetchClaudeOauthUsage(token);
  });
