import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

/**
 * Set only by a plain full provider refresh, which is what the usage pages send. Startup,
 * periodic health checks, and other refreshes leave it unset, so they never run `agy /usage`.
 */
export const AntigravityUsageRefreshRequested = Context.Reference<boolean>(
  "t3/provider/AntigravityUsageRefreshRequested",
  { defaultValue: () => false },
);

/** Official CLI usage query: `agy -p /usage --output-format json`. */
export const ANTIGRAVITY_USAGE_ARGS = ["-p", "/usage", "--output-format", "json"] as const;
const ANTIGRAVITY_USAGE_CACHE_TTL_MS = 30 * 60_000;
const USAGE_TIMEOUT = "18 seconds";
const USAGE_MAX_OUTPUT_BYTES = 1024 * 1024;
// Keep SIGTERM-ignoring CLIs from blocking the timeout.
const USAGE_FORCE_KILL_AFTER = "1 second";
const SSH_EXECUTABLE = "/usr/bin/ssh";
const SSH_CONNECTION_FAILED_EXIT = 255;
const COMMAND_NOT_FOUND_EXIT = 127;
const DEFAULT_GUEST_AGY_PATH = "/home/cage/.local/bin/agy";
const CAGE_LIMA_DIRECTORY = [".claude-cage", "state", "lima"] as const;
const CAGE_WORKSPACE_PREFIX = "claude-cage-workspace-";
// Ssh joins remote arguments into one shell command line, so only plain absolute paths pass.
const SAFE_GUEST_PATH = /^\/[A-Za-z0-9._/-]+$/;
const SAFE_SSH_HOST = /^[A-Za-z0-9._-]+$/;

export type AntigravityUsageSource = "host" | "cage";

/** Only the two known instances can query usage; `T3_ANTIGRAVITY_USAGE_SOURCE` can override their source. */
export function antigravityUsageSource(
  instanceId: string,
  environment: NodeJS.ProcessEnv,
): AntigravityUsageSource | undefined {
  if (instanceId !== "antigravity" && instanceId !== "antigravity_2") return undefined;
  const configured = environment.T3_ANTIGRAVITY_USAGE_SOURCE?.trim().toLowerCase();
  if (configured === "host" || configured === "cage") return configured;
  return instanceId === "antigravity" ? "host" : "cage";
}

const UsageBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(Schema.String)),
  remaining_fraction: Schema.optional(Schema.Unknown),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
const UsageResponse = Schema.Struct({
  status: Schema.String,
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.Literal("usage"),
        data: Schema.Struct({
          groups: Schema.Array(
            Schema.Struct({
              name: Schema.optional(Schema.NullOr(Schema.String)),
              buckets: Schema.Array(UsageBucket),
            }),
          ),
        }),
      }),
    ),
  ),
});
// Failure envelopes need not carry a valid success payload. Only recognized
// official JSON errors are classified; raw output never reaches clients.
const UsageFailure = Schema.Struct({
  status: Schema.Literal("ERROR"),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  response: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeUsageResponse = Schema.decodeUnknownOption(UsageResponse);
const decodeUsageFailure = Schema.decodeUnknownOption(UsageFailure);

export const ANTIGRAVITY_USAGE_MESSAGES = {
  unsupported: "This Antigravity instance has no usage source. Set T3_ANTIGRAVITY_USAGE_SOURCE.",
  ineligible:
    "Headless agy /usage was rejected by its account or location eligibility check. Interactive /usage may behave differently; this does not by itself mean you are signed out.",
  signInRequired:
    "Antigravity usage requires sign-in. Sign in to the official Antigravity CLI for this account, then refresh limits.",
  notFound:
    "Antigravity usage executable was not found. Check the Antigravity installation or the configured binary path.",
  permission:
    "Antigravity usage executable could not be started. Check its execute permission and host policy.",
  cageConfigMissing:
    "Claude Cage VM SSH config was not found. Start the Cage VM, then refresh limits.",
  cageUnreachable:
    "Claude Cage VM is not running or SSH could not connect. Start the Cage VM, then refresh limits.",
  cageAgyMissing: "Antigravity CLI was not found in the Claude Cage VM.",
  sshMissing: "The SSH client was not found on this host.",
  timeout: "Antigravity usage exceeded the 18-second timeout or was interrupted.",
  outputLimit: "Antigravity usage output exceeded the size limit.",
  invalid: "Antigravity usage returned invalid data.",
  notSuccessful: "Antigravity usage query was not successful.",
  noQuota: "Antigravity did not report any usable quota information.",
  failed: "Could not read Antigravity limits. Refresh limits to retry.",
} as const;

function commandFailedMessage(code: number) {
  return `Antigravity usage command failed (exit ${code}). Check the official CLI for this account.`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function usageDiagnostic(payload: unknown): string | undefined {
  const failure = decodeUsageFailure(payload);
  if (Option.isNone(failure)) return undefined;
  const detail = `${failure.value.error ?? ""}\n${failure.value.response ?? ""}`;
  if (
    /\bnot (?:currently )?available in your (?:location|country|region)\b|\bnot eligible\b|\blocation is not supported\b|\bineligible\b/i.test(
      detail,
    )
  ) {
    return ANTIGRAVITY_USAGE_MESSAGES.ineligible;
  }
  if (
    /\bauthentication required\b|\bnot (?:logged|signed) in\b|\bplease (?:log|sign) in\b|\blogin required\b|\bsign[- ]in required\b|\bre-?authenticate\b|\b(?:log|sign) in again\b/i.test(
      detail,
    )
  ) {
    return ANTIGRAVITY_USAGE_MESSAGES.signInRequired;
  }
  return undefined;
}

const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function resetTime(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_PATTERN.exec(trimmed);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return undefined;
  }
  // Reject calendar rollovers such as 2026-02-30.
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (daysInMonth === undefined || day > daysInMonth) return undefined;
  const parsed = DateTime.make(trimmed);
  // Drop placeholders such as 1970-01-01 or 0001-01-01.
  return Option.isSome(parsed) && DateTime.toEpochMillis(parsed.value) > 0
    ? DateTime.formatIso(parsed.value)
    : undefined;
}

function groupLabel(name: string | null | undefined): string {
  return (name ?? "")
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();
}

function windowLabel(bucket: typeof UsageBucket.Type): string {
  const window = bucket.window?.trim().toLowerCase();
  if (window === "5h") return "5-hour";
  if (window === "weekly") return "Weekly";
  return (
    (bucket.name ?? "")
      .trim()
      .replace(/(?:\s+Limit)?\s+Remaining$/i, "")
      .trim() || "Quota"
  );
}

/** Windows from the official `agy -p /usage --output-format json` answer, labeled `<group> · <window>`. */
function antigravityCliUsageWindows(
  response: typeof UsageResponse.Type,
): ServerProviderUsageWindow[] {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of response.command?.data.groups ?? []) {
    const family = groupLabel(group.name);
    for (const bucket of group.buckets) {
      const disabled = bucket.disabled === true;
      const fraction = bucket.remaining_fraction;
      const validFraction =
        typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1;
      if (!validFraction && !disabled) continue;
      if (windows.has(bucket.id)) continue;
      const window = bucket.window?.trim().toLowerCase();
      const kind: ServerProviderUsageWindow["kind"] =
        window === "weekly" ? "weekly" : window === "5h" ? "session" : "other";
      const resetsAt = resetTime(bucket.reset_time);
      const label = windowLabel(bucket);
      windows.set(bucket.id, {
        id: bucket.id,
        label: family ? `${family} · ${label}` : label,
        kind,
        usedPercent: validFraction ? (1 - fraction) * 100 : 100,
        ...(disabled ? { disabled } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        ...(kind === "weekly"
          ? { windowDurationMins: 10080 }
          : kind === "session"
            ? { windowDurationMins: 300 }
            : {}),
      });
    }
  }
  return [...windows.values()];
}

class UsageOutputLimit extends Schema.TaggedError<UsageOutputLimit>()("UsageOutputLimit", {}) {}
const isUsageOutputLimit = Schema.is(UsageOutputLimit);

type UsageRun =
  | { readonly _tag: "Exited"; readonly code: number; readonly stdout: string }
  | {
      readonly _tag: "Failed";
      readonly reason: "notFound" | "permission" | "timeout" | "outputLimit" | "other";
    };

const collectLimited = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  stream.pipe(
    Stream.runFoldEffect<
      { readonly chunks: Uint8Array[]; readonly bytes: number },
      Uint8Array,
      UsageOutputLimit,
      never
    >(
      () => ({ chunks: [], bytes: 0 }),
      (state, chunk) => {
        if (state.bytes + chunk.byteLength > USAGE_MAX_OUTPUT_BYTES) {
          return Effect.fail(new UsageOutputLimit());
        }
        state.chunks.push(chunk);
        return Effect.succeed({ chunks: state.chunks, bytes: state.bytes + chunk.byteLength });
      },
    ),
    Effect.map((state) => new TextDecoder().decode(Buffer.concat(state.chunks, state.bytes))),
  );

// Never keep the original error: its cause may carry stderr, paths, or credentials.
function classifyRunFailure(error: unknown): Extract<UsageRun, { _tag: "Failed" }>["reason"] {
  if (isUsageOutputLimit(error)) return "outputLimit";
  if (PlatformError.isPlatformError(error) && error.reason._tag !== "BadArgument") {
    switch (error.reason._tag) {
      case "NotFound":
        return "notFound";
      case "PermissionDenied":
        return "permission";
      case "TimedOut":
        return "timeout";
    }
  }
  return "other";
}

const runCommand = Effect.fn("AntigravityUsageProbe.runCommand")(
  function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    command: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], {
        env,
        extendEnv: false,
        shell: false,
        forceKillAfter: USAGE_FORCE_KILL_AFTER,
      }),
    );
    const [stdout] = yield* Effect.all(
      [collectLimited(child.stdout), collectLimited(child.stderr)],
      { concurrency: "unbounded" },
    );
    const code = yield* child.exitCode;
    return { _tag: "Exited", code: Number(code), stdout } satisfies UsageRun;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOption(USAGE_TIMEOUT),
      Effect.map((result): UsageRun =>
        Option.isSome(result) ? result.value : { _tag: "Failed", reason: "timeout" },
      ),
      Effect.catch((error) =>
        Effect.succeed<UsageRun>({ _tag: "Failed", reason: classifyRunFailure(error) }),
      ),
      Effect.catchDefect(() => Effect.succeed<UsageRun>({ _tag: "Failed", reason: "other" })),
    ),
);

/** The first concrete `Host <alias>` of a Lima ssh.config. */
export function firstSshHost(config: string): string | undefined {
  for (const line of config.split(/\r?\n/)) {
    const match = /^\s*Host\s+(\S+)/i.exec(line);
    if (match?.[1] && SAFE_SSH_HOST.test(match[1])) return match[1];
  }
  return undefined;
}

type CacheEntry = { readonly value: ServerProviderUsageLimits; readonly expiresAt: number };

interface CacheState {
  readonly cached: CacheEntry | undefined;
  readonly inFlight: Deferred.Deferred<ServerProviderUsageLimits> | undefined;
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly instanceId: string;
  /** Resolves the host's official Antigravity CLI; `None` counts as a missing executable. */
  readonly resolveExecutable: Effect.Effect<Option.Option<{ readonly executablePath: string }>>;
  /** The instance's process environment, inherited as-is apart from disabling auto-update. */
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cacheTtlMs?: number;
}) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const crypto = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const cacheTtlMs = input.cacheTtlMs ?? ANTIGRAVITY_USAGE_CACHE_TTL_MS;
  const source = antigravityUsageSource(input.instanceId, input.environment);
  const environment: NodeJS.ProcessEnv = {
    ...input.environment,
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  };

  const findCageSshConfig = Effect.gen(function* () {
    const configured = input.environment.T3_ANTIGRAVITY_CAGE_SSH_CONFIG?.trim();
    if (configured) {
      return (yield* fileSystem.exists(configured)) ? configured : undefined;
    }
    const limaDirectory = path.join(input.homeDirectory, ...CAGE_LIMA_DIRECTORY);
    const entries = yield* fileSystem
      .readDirectory(limaDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries.filter((name) => name.startsWith(CAGE_WORKSPACE_PREFIX)).sort()) {
      const candidate = path.join(limaDirectory, entry, "ssh.config");
      if (yield* fileSystem.exists(candidate)) return candidate;
    }
    return undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

  type Launch =
    | { readonly _tag: "Launch"; readonly command: string; readonly args: ReadonlyArray<string> }
    | { readonly _tag: "Unavailable"; readonly message: string };

  const unavailable = (message: string): Launch => ({ _tag: "Unavailable", message });
  const prepareLaunch = (mode: AntigravityUsageSource): Effect.Effect<Launch> =>
    mode === "host"
      ? input.resolveExecutable.pipe(
          Effect.map((executable): Launch =>
            Option.isSome(executable)
              ? {
                  _tag: "Launch",
                  command: executable.value.executablePath,
                  args: ANTIGRAVITY_USAGE_ARGS,
                }
              : unavailable(ANTIGRAVITY_USAGE_MESSAGES.notFound),
          ),
        )
      : Effect.gen(function* () {
          const guestAgyPath =
            input.environment.T3_ANTIGRAVITY_CAGE_AGY_PATH?.trim() || DEFAULT_GUEST_AGY_PATH;
          if (!SAFE_GUEST_PATH.test(guestAgyPath)) {
            return unavailable(ANTIGRAVITY_USAGE_MESSAGES.cageAgyMissing);
          }
          const sshConfig = yield* findCageSshConfig;
          const host =
            sshConfig === undefined
              ? undefined
              : firstSshHost(
                  yield* fileSystem.readFileString(sshConfig).pipe(Effect.orElseSucceed(() => "")),
                );
          if (sshConfig === undefined || host === undefined) {
            return unavailable(ANTIGRAVITY_USAGE_MESSAGES.cageConfigMissing);
          }
          return {
            _tag: "Launch",
            command: SSH_EXECUTABLE,
            args: [
              "-F",
              sshConfig,
              "-o",
              "BatchMode=yes",
              "-o",
              "ConnectTimeout=5",
              host,
              "--",
              guestAgyPath,
              ...ANTIGRAVITY_USAGE_ARGS,
            ],
          } satisfies Launch;
        });

  const sha256 = Effect.fnUntraced(function* (text: string) {
    const digest = yield* crypto.digest(Digest.sha256, new TextEncoder().encode(text));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (source === undefined) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: ANTIGRAVITY_USAGE_MESSAGES.unsupported,
      });
    }
    const failed = (message: string) => ({
      ...makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message }),
      usageSource: source,
    });
    const launch = yield* prepareLaunch(source);
    if (launch._tag === "Unavailable") return failed(launch.message);
    const run = yield* runCommand(spawner, launch.command, launch.args, environment);
    if (run._tag === "Failed") {
      if (source === "cage" && run.reason === "notFound") {
        return failed(ANTIGRAVITY_USAGE_MESSAGES.sshMissing);
      }
      return failed(ANTIGRAVITY_USAGE_MESSAGES[run.reason === "other" ? "failed" : run.reason]);
    }
    // Official error envelopes may arrive with a zero or non-zero exit.
    const payload = parseJson(run.stdout);
    const diagnostic = usageDiagnostic(payload);
    if (diagnostic) return failed(diagnostic);
    if (run.code !== 0) {
      if (source === "cage" && run.code === SSH_CONNECTION_FAILED_EXIT) {
        return failed(ANTIGRAVITY_USAGE_MESSAGES.cageUnreachable);
      }
      if (run.code === COMMAND_NOT_FOUND_EXIT) {
        return failed(
          source === "cage"
            ? ANTIGRAVITY_USAGE_MESSAGES.cageAgyMissing
            : ANTIGRAVITY_USAGE_MESSAGES.notFound,
        );
      }
      return failed(commandFailedMessage(run.code));
    }
    const response = decodeUsageResponse(payload);
    if (Option.isNone(response)) return failed(ANTIGRAVITY_USAGE_MESSAGES.invalid);
    if (response.value.status !== "SUCCESS") {
      return failed(ANTIGRAVITY_USAGE_MESSAGES.notSuccessful);
    }
    if (!response.value.command) return failed(ANTIGRAVITY_USAGE_MESSAGES.invalid);
    const windows = antigravityCliUsageWindows(response.value);
    if (windows.length === 0) return failed(ANTIGRAVITY_USAGE_MESSAGES.noQuota);
    return {
      ...makeUsageLimits({ checkedAt, windows }),
      // One key per source and instance keeps the two accounts apart in every pool.
      credentialFingerprint: yield* sha256(`antigravity-usage ${source} ${input.instanceId}`),
      usageSource: source,
    };
  });
  const unexpectedFailure = Effect.gen(function* () {
    return makeUnavailableUsageLimits({
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      reason: "probeFailed",
      message: ANTIGRAVITY_USAGE_MESSAGES.failed,
    });
  });
  const safeRead = read.pipe(Effect.catchDefect(() => unexpectedFailure));

  // Successful reads are reused for the TTL; failures are not cached so a retry runs again.
  // Concurrent callers share one in-flight read, which runs in the provider scope so a caller's
  // interruption cannot cancel it for the others.
  const state = yield* Ref.make<CacheState>({ cached: undefined, inFlight: undefined });
  const probe = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const owned = yield* Deferred.make<ServerProviderUsageLimits>();
    const step = yield* Ref.modify(
      state,
      (
        current,
      ): readonly [
        (
          | { readonly _tag: "Cached"; readonly value: ServerProviderUsageLimits }
          | { readonly _tag: "Await"; readonly deferred: typeof owned; readonly owner: boolean }
        ),
        CacheState,
      ] => {
        if (current.cached && current.cached.expiresAt > now) {
          return [{ _tag: "Cached", value: current.cached.value }, current];
        }
        if (current.inFlight) {
          return [{ _tag: "Await", deferred: current.inFlight, owner: false }, current];
        }
        return [
          { _tag: "Await", deferred: owned, owner: true },
          { cached: undefined, inFlight: owned },
        ];
      },
    );
    if (step._tag === "Cached") return step.value;
    if (step.owner) {
      yield* safeRead.pipe(
        Effect.onExit((exit) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((finishedAt) =>
              Ref.update(state, (current) =>
                current.inFlight !== owned
                  ? current
                  : {
                      inFlight: undefined,
                      cached:
                        Exit.isSuccess(exit) &&
                        !exit.value.unavailable &&
                        exit.value.windows.length > 0
                          ? { value: exit.value, expiresAt: finishedAt + cacheTtlMs }
                          : undefined,
                    },
              ),
            ),
            Effect.andThen(Deferred.done(owned, exit)),
          ),
        ),
        Effect.forkIn(scope),
      );
    }
    return yield* Deferred.await(step.deferred);
  });
  return {
    source,
    probe,
    // A read still in flight finishes for its callers but is not cached.
    clear: Ref.set(state, { cached: undefined, inFlight: undefined }),
  };
});
