/**
 * Reads Codex session rollout JSONL files and aggregates token usage.
 *
 * Codex writes one rollout JSONL per session under
 * `~/.codex/sessions/YYYY/MM/DD/rollout-<uuid>.jsonl`.  Each line in the
 * file is a JSON object; lines whose `type` is `"token_count"` carry a
 * cumulative token snapshot for that session.
 *
 * This module scans the sessions directory for the most recently modified
 * rollout file, reads its last `token_count` entry, and returns a usage
 * snapshot object that `normalizeProviderUsageSnapshot` can interpret.
 *
 * The snapshot contains two rolling windows keyed `five_hour` and
 * `seven_day`, each with a `windowDurationMins` and `rateLimitType` field
 * so the UI normaliser creates labelled rows ("5h" / "7d").  Token counts
 * are surfaced as `totalTokens`; no utilisation percentage is emitted
 * because the JSONL does not include the subscriber's token limit.
 */
import { Data, Effect } from "effect";

const SESSIONS_SUBDIR = "sessions";
const ROLLOUT_GLOB = "rollout-*.jsonl";
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;

export class CodexRolloutUsageError extends Data.TaggedError("CodexRolloutUsageError")<{
  readonly reason:
    | "sessions-dir-missing"
    | "no-rollout-files"
    | "read-error"
    | "parse-error";
  readonly message: string;
}> {}

export interface CodexRolloutUsageEnv {
  readonly homeDir?: string;
  readonly codexConfigDir?: string;
}

interface TokenCountEntry {
  readonly type: "token_count";
  readonly timestamp?: string;
  readonly payload?: {
    readonly input?: number;
    readonly cached_input?: number;
    readonly output?: number;
    readonly reasoning?: number;
    readonly total?: number;
  };
}

function isTokenCountEntry(line: unknown): line is TokenCountEntry {
  return (
    typeof line === "object" &&
    line !== null &&
    (line as Record<string, unknown>).type === "token_count"
  );
}

function readEnvFromProcess(): CodexRolloutUsageEnv {
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const homeDir = env.HOME ?? env.USERPROFILE;
  const codexConfigDir = env.CODEX_HOME ?? env.CODEX_CONFIG_DIR;
  return {
    ...(homeDir ? { homeDir } : {}),
    ...(codexConfigDir ? { codexConfigDir } : {}),
  };
}

function resolveSessionsPath(env: CodexRolloutUsageEnv): string {
  const base =
    (env.codexConfigDir && env.codexConfigDir.length > 0 ? env.codexConfigDir : undefined) ??
    (env.homeDir && env.homeDir.length > 0 ? `${env.homeDir}/.codex` : ".codex");
  return `${base.replace(/[\\/]+$/, "")}/${SESSIONS_SUBDIR}`;
}

/**
 * Recursively finds all rollout JSONL files under `dir`, returning them with
 * their last-modified time so the caller can pick the most recent.
 */
const findRolloutFiles = (
  dir: string,
): Effect.Effect<
  ReadonlyArray<{ readonly path: string; readonly mtime: number }>,
  CodexRolloutUsageError
> =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const path = yield* Effect.promise(() => import("node:path"));

    const walk = async (
      current: string,
      depth: number,
    ): Promise<Array<{ path: string; mtime: number }>> => {
      if (depth > 5) {
        return [];
      }
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        return [];
      }

      const results: Array<{ path: string; mtime: number }> = [];
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          results.push(...(await walk(fullPath, depth + 1)));
        } else if (
          entry.isFile() &&
          entry.name.startsWith("rollout-") &&
          entry.name.endsWith(".jsonl")
        ) {
          try {
            const stat = await fs.stat(fullPath);
            results.push({ path: fullPath, mtime: stat.mtimeMs });
          } catch {
            // skip unreadable files
          }
        }
      }
      return results;
    };

    const files = yield* Effect.tryPromise({
      try: () => walk(dir, 0),
      catch: (cause) =>
        new CodexRolloutUsageError({
          reason: "read-error",
          message: `Failed to scan Codex sessions directory: ${String(cause)}`,
        }),
    });

    return files;
  });

/**
 * Reads the last `token_count` line from a JSONL file.
 */
const readLastTokenCount = (
  filePath: string,
): Effect.Effect<TokenCountEntry | undefined, CodexRolloutUsageError> =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const raw = yield* Effect.tryPromise({
      try: () => fs.readFile(filePath, "utf8"),
      catch: (cause) =>
        new CodexRolloutUsageError({
          reason: "read-error",
          message: `Failed to read rollout file ${filePath}: ${String(cause)}`,
        }),
    });

    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    let lastEntry: TokenCountEntry | undefined;

    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      if (isTokenCountEntry(parsed)) {
        lastEntry = parsed;
      }
    }

    return lastEntry;
  });

export interface CodexRolloutUsageSnapshot {
  readonly five_hour: {
    readonly rateLimitType: "five_hour";
    readonly windowDurationMins: 300;
    readonly totalTokens: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  readonly seven_day: {
    readonly rateLimitType: "seven_day";
    readonly windowDurationMins: 10080;
    readonly totalTokens: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  readonly sessionPath: string;
}

/**
 * Scans the Codex sessions directory, finds the most recently modified rollout
 * JSONL, reads the last token_count entry from it, and returns a structured
 * snapshot.  Only files whose modification time falls within the relevant
 * rolling window are counted.
 */
export const readCodexRolloutUsage = (
  env: CodexRolloutUsageEnv = readEnvFromProcess(),
): Effect.Effect<CodexRolloutUsageSnapshot, CodexRolloutUsageError> =>
  Effect.gen(function* () {
    const sessionsDir = resolveSessionsPath(env);

    const allFiles = yield* findRolloutFiles(sessionsDir);

    if (allFiles.length === 0) {
      return yield* new CodexRolloutUsageError({
        reason: "no-rollout-files",
        message: `No Codex rollout files found in ${sessionsDir}.`,
      });
    }

    const now = Date.now();

    // Collect token totals from files within the respective rolling windows
    const fiveHourFiles = allFiles.filter((f) => now - f.mtime < FIVE_HOUR_MS);
    const sevenDayFiles = allFiles.filter((f) => now - f.mtime < SEVEN_DAY_MS);

    // Use the most recent file as the "current" session reference
    const sortedByMtime = [...allFiles].sort((a, b) => b.mtime - a.mtime);
    const mostRecent = sortedByMtime[0]!;

    const readTokensFromFiles = (
      files: ReadonlyArray<{ readonly path: string; readonly mtime: number }>,
    ): Effect.Effect<{ total: number; input: number; output: number }, never> =>
      Effect.gen(function* () {
        let total = 0;
        let input = 0;
        let output = 0;

        for (const file of files) {
          const entry = yield* readLastTokenCount(file.path).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (entry?.payload) {
            total += entry.payload.total ?? 0;
            input += entry.payload.input ?? 0;
            output += entry.payload.output ?? 0;
          }
        }

        return { total, input, output };
      });

    const fiveHourTotals = yield* readTokensFromFiles(fiveHourFiles);
    const sevenDayTotals = yield* readTokensFromFiles(sevenDayFiles);

    return {
      five_hour: {
        rateLimitType: "five_hour",
        windowDurationMins: 300,
        totalTokens: fiveHourTotals.total,
        inputTokens: fiveHourTotals.input,
        outputTokens: fiveHourTotals.output,
      },
      seven_day: {
        rateLimitType: "seven_day",
        windowDurationMins: 10080,
        totalTokens: sevenDayTotals.total,
        inputTokens: sevenDayTotals.input,
        outputTokens: sevenDayTotals.output,
      },
      sessionPath: mostRecent.path,
    };
  });

/**
 * Default fetcher used by the Codex adapter's usage poller.
 * Returns the raw rollout usage snapshot (the server's
 * `normalizeProviderUsageSnapshot` handles the shape).
 * Returns `undefined` when no rollout files exist (non-fatal).
 */
export const defaultCodexRolloutUsageFetcher = (): Effect.Effect<
  unknown | undefined,
  CodexRolloutUsageError
> =>
  readCodexRolloutUsage().pipe(
    Effect.map((snapshot) => snapshot as unknown),
    Effect.catch((err: CodexRolloutUsageError) => {
      if (err.reason === "no-rollout-files" || err.reason === "sessions-dir-missing") {
        return Effect.succeed(undefined as unknown | undefined);
      }
      return Effect.fail(err);
    }),
  );
