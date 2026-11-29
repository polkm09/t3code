import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ANTIGRAVITY_FAKE_SSH_CONNECTION } from "./antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_USAGE_ARGS,
  ANTIGRAVITY_USAGE_MESSAGES,
  makeAntigravityUsageProbe,
} from "./antigravityUsageLimits.ts";

// Sensitive values a misbehaving CLI could print. None may reach a probe result.
const SECRETS = [
  "someone@example.com",
  "ya29.SENTINEL-ACCESS-TOKEN",
  "1//SENTINEL-REFRESH-TOKEN",
  "https://accounts.google.com/o/oauth2/auth?client_id=SENTINEL",
  "SENTINEL-STDERR-DETAIL",
] as const;

const usage = (groups: unknown) =>
  JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });

const officialUsage = usage([
  {
    name: "Gemini Models",
    buckets: [
      {
        id: "gemini-weekly",
        name: "Weekly Limit Remaining",
        window: "weekly",
        remaining_fraction: 0.96,
        reset_time: "2026-10-12T19:41:43Z",
      },
      {
        id: "gemini-5h",
        name: "5h Limit Remaining",
        window: "5h",
        remaining_fraction: 0.91,
        reset_time: "2026-10-09T16:06:01Z",
      },
    ],
  },
  {
    name: "Claude and GPT models",
    buckets: [
      {
        id: "3p-weekly",
        name: "Weekly Limit Remaining",
        window: "weekly",
        remaining_fraction: 0,
        reset_time: "2026-10-10T15:28:22Z",
      },
      {
        id: "3p-5h",
        name: "5h Limit Remaining",
        window: "5h",
        remaining_fraction: 0.44,
        reset_time: "2026-10-09T16:06:30Z",
      },
    ],
  },
]);

type Behavior =
  | {
      readonly _tag: "exit";
      readonly code?: number;
      readonly stdout?: string;
      readonly stderr?: string;
      /** Holds the exit until opened, so concurrent callers overlap. */
      readonly gate?: Deferred.Deferred<void>;
      readonly released?: Deferred.Deferred<void>;
    }
  | { readonly _tag: "spawnError"; readonly reason: PlatformError.SystemErrorTag }
  | { readonly _tag: "hang" }
  | { readonly _tag: "flood"; readonly stream: "stdout" | "stderr" };

interface Launch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly extendEnv: boolean | undefined;
  readonly shell: boolean | string | undefined;
}

const text = (value: string) => Stream.encodeText(Stream.make(value));

function fakeSpawner(
  behavior: () => Behavior,
  launches: Launch[],
  started: Deferred.Deferred<void>,
) {
  return ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand") return Effect.die("unexpected pipeline");
    launches.push({
      command: command.command,
      args: command.args.map(String),
      env: command.options.env as NodeJS.ProcessEnv | undefined,
      extendEnv: command.options.extendEnv,
      shell: command.options.shell,
    });
    Deferred.doneUnsafe(started, Effect.void);
    const current = behavior();
    if (current._tag === "spawnError") {
      return Effect.fail(
        PlatformError.systemError({
          _tag: current.reason,
          module: "ChildProcess",
          method: "spawn",
          description: SECRETS.join(" "),
          cause: new Error(SECRETS.join(" ")),
        }),
      );
    }
    const flood = Stream.encodeText(Stream.make("x".repeat(600 * 1024), "y".repeat(600 * 1024)));
    const stdout =
      current._tag === "exit"
        ? text(current.stdout ?? "")
        : current._tag === "flood" && current.stream === "stdout"
          ? flood
          : current._tag === "hang"
            ? Stream.never
            : Stream.empty;
    const stderr =
      current._tag === "exit"
        ? text(current.stderr ?? "")
        : current._tag === "flood" && current.stream === "stderr"
          ? flood
          : Stream.empty;
    const exitCode = ChildProcessSpawner.ExitCode(
      current._tag === "exit" ? (current.code ?? 0) : 0,
    );
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(900_000_301),
      exitCode:
        current._tag === "hang"
          ? Effect.never
          : current._tag === "exit" && current.gate
            ? Deferred.await(current.gate).pipe(Effect.as(exitCode))
            : Effect.succeed(exitCode),
      isRunning: Effect.succeed(current._tag === "hang"),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout,
      stderr,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
    const released = current._tag === "exit" ? current.released : undefined;
    return released
      ? Effect.acquireRelease(Effect.succeed(handle), () => Deferred.succeed(released, undefined))
      : Effect.succeed(handle);
  });
}

const BASE_ENVIRONMENT = { PATH: "/usr/bin", HOME: "/home/someone" };

const fixture = Effect.fn("AntigravityUsageTest.fixture")(function* (
  initial: Behavior,
  options: {
    readonly instanceId?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly profileDirectory?: string;
    readonly authMethod?: "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform";
    readonly missingExecutable?: boolean;
    readonly cacheTtlMs?: number;
  } = {},
) {
  const launches: Launch[] = [];
  const started = yield* Deferred.make<void>();
  let behavior = initial;
  const usageProbe = yield* makeAntigravityUsageProbe({
    instanceId: options.instanceId ?? "antigravity",
    resolveExecutable: Effect.succeed(
      options.missingExecutable
        ? Option.none()
        : Option.some({ executablePath: "/opt/antigravity/bin/agy" }),
    ),
    environment: options.environment ?? BASE_ENVIRONMENT,
    profileDirectory: options.profileDirectory ?? "/profiles/antigravity",
    authMethod: options.authMethod ?? "oauth-personal",
    ...(options.cacheTtlMs === undefined ? {} : { cacheTtlMs: options.cacheTtlMs }),
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      fakeSpawner(() => behavior, launches, started),
    ),
  );
  return {
    ...usageProbe,
    launches,
    started: Deferred.await(started),
    setBehavior: (next: Behavior) => {
      behavior = next;
    },
  };
});

const expectNoSecrets = (value: unknown) => {
  const serialized = JSON.stringify(value);
  for (const secret of SECRETS) expect(serialized).not.toContain(secret);
};

const sha256 = Effect.fnUntraced(function* (value: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(value),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(nodeLayer));

describe("Antigravity usage limits via the official CLI on the host", () => {
  it.effect(
    "runs `agy -p /usage --output-format json` with isolated environments and fingerprints for three instances",
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profiles = yield* fs.makeTempDirectoryScoped();
          const fingerprints = new Set();
          const homes = new Set<string>();
          for (const [instanceId, sshConnection] of [
            ["antigravity", undefined],
            ["antigravity_2", ""],
            ["antigravity_3", "192.0.2.1 1234 192.0.2.2 22"],
          ] as const) {
            const profileDirectory = `${profiles}${path.sep}.${path.sep}${instanceId}`;
            yield* fs.makeDirectory(profileDirectory);
            const gate = yield* Deferred.make<void>();
            const { probe, launches, started } = yield* fixture(
              { _tag: "exit", stdout: officialUsage, gate },
              {
                instanceId,
                profileDirectory,
                environment: {
                  ...BASE_ENVIRONMENT,
                  USERPROFILE: "/host-profile",
                  SSH_CONNECTION: sshConnection,
                  GEMINI_HOME: "/other-profile",
                  GEMINI_API_KEY: "external",
                  GOOGLE_API_KEY: "external",
                  GOOGLE_APPLICATION_CREDENTIALS: "/external",
                  GOOGLE_GENAI_USE_VERTEXAI: "true",
                  agy_cli_force_file_token_storage: "0",
                },
              },
            );
            const fiber = yield* probe.pipe(Effect.forkChild);
            yield* started;
            const home = launches[0]?.env?.HOME ?? "";
            expect(path.basename(home)).toMatch(/^t3-agy-usage-/);
            homes.add(home);
            expect(yield* fs.readLink(path.join(home, ".gemini"))).toBe(
              path.resolve(profileDirectory),
            );
            expect(launches).toEqual([
              {
                command: "/opt/antigravity/bin/agy",
                args: [...ANTIGRAVITY_USAGE_ARGS],
                shell: false,
                extendEnv: false,
                env: {
                  ...BASE_ENVIRONMENT,
                  HOME: home,
                  USERPROFILE: home,
                  SSH_CONNECTION: sshConnection || ANTIGRAVITY_FAKE_SSH_CONNECTION,
                  GEMINI_HOME: profileDirectory,
                  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
                  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
                },
              },
            ]);
            yield* Deferred.succeed(gate, undefined);
            const limits = yield* Fiber.join(fiber);
            expect(limits.unavailable).toBeUndefined();
            expect(limits.usageSource).toBeUndefined();
            fingerprints.add(limits.credentialFingerprint);
            expect(yield* fs.exists(home)).toBe(false);
            expect(yield* fs.exists(profileDirectory)).toBe(true);
          }
          expect(fingerprints.size).toBe(3);
          expect(homes.size).toBe(3);
        }),
      ),
  );

  it.effect("reports Gemini and shared Claude/GPT five-hour and weekly windows", () =>
    run(
      Effect.gen(function* () {
        const { probe } = yield* fixture({ _tag: "exit", stdout: officialUsage });
        const limits = yield* probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.credentialFingerprint).toBe(
          yield* sha256("antigravity-usage 11:antigravity/profiles/antigravity"),
        );
        expect(limits.windows).toHaveLength(4);
        const byId = new Map(limits.windows.map((window) => [window.id, window]));
        expect(byId.get("gemini-weekly")).toMatchObject({
          label: "Gemini · Weekly",
          kind: "weekly",
          windowDurationMins: 10080,
          resetsAt: "2026-10-12T19:41:43.000Z",
        });
        expect(byId.get("gemini-weekly")?.usedPercent).toBeCloseTo(4);
        expect(byId.get("gemini-5h")).toMatchObject({
          label: "Gemini · 5-hour",
          kind: "session",
          windowDurationMins: 300,
        });
        expect(byId.get("3p-weekly")).toMatchObject({
          label: "Claude and GPT · Weekly",
          kind: "weekly",
          usedPercent: 100,
          resetsAt: "2026-10-10T15:28:22.000Z",
        });
        expect(byId.get("3p-5h")?.usedPercent).toBeCloseTo(56);
      }),
    ),
  );

  it.effect("keeps disabled buckets and skips active buckets with invalid fractions", () =>
    run(
      Effect.gen(function* () {
        const { probe } = yield* fixture({
          _tag: "exit",
          stdout: usage([
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "disabled",
                  name: "x",
                  window: "weekly",
                  remaining_fraction: 0.5,
                  disabled: true,
                },
                { id: "disabled-missing", name: "x", window: "5h", disabled: true },
                {
                  id: "disabled-invalid",
                  name: "x",
                  window: "5h",
                  remaining_fraction: "invalid",
                  disabled: true,
                },
                { id: "missing", name: "x", window: "5h" },
                { id: "null", name: "x", window: "5h", remaining_fraction: null },
                { id: "over", name: "x", window: "5h", remaining_fraction: 1.01 },
                { id: "under", name: "x", window: "5h", remaining_fraction: -0.1 },
                {
                  id: "monthly",
                  name: "Monthly Credits Remaining",
                  window: "monthly",
                  remaining_fraction: 0.25,
                },
              ],
            },
          ]),
        });
        expect((yield* probe).windows).toEqual([
          {
            id: "disabled-invalid",
            label: "Gemini · 5-hour",
            kind: "session",
            usedPercent: 100,
            disabled: true,
            windowDurationMins: 300,
          },
          {
            id: "disabled-missing",
            label: "Gemini · 5-hour",
            kind: "session",
            usedPercent: 100,
            disabled: true,
            windowDurationMins: 300,
          },
          {
            id: "disabled",
            label: "Gemini · Weekly",
            kind: "weekly",
            usedPercent: 50,
            disabled: true,
            windowDurationMins: 10080,
          },
          { id: "monthly", label: "Gemini · Monthly Credits", kind: "other", usedPercent: 75 },
        ]);
      }),
    ),
  );

  it.effect("reports no quota when the groups are empty", () =>
    run(
      Effect.gen(function* () {
        for (const groups of [[], [{ name: "Gemini", buckets: [] }]]) {
          const { probe } = yield* fixture({ _tag: "exit", stdout: usage(groups) });
          const limits = yield* probe;
          expect(limits.windows).toEqual([]);
          expect(limits.unavailable).toEqual({
            reason: "probeFailed",
            message: ANTIGRAVITY_USAGE_MESSAGES.noQuota,
          });
        }
      }),
    ),
  );

  it.effect("drops invalid and placeholder reset times", () =>
    run(
      Effect.gen(function* () {
        const bucket = (id: string, reset_time: unknown) => ({
          id,
          name: id,
          window: "5h",
          remaining_fraction: 0.5,
          reset_time,
        });
        const { probe } = yield* fixture({
          _tag: "exit",
          stdout: usage([
            {
              name: "",
              buckets: [
                bucket("epoch", "1970-01-01T00:00:00Z"),
                bucket("year-one", "0001-01-01T00:00:00Z"),
                bucket("garbage", "not a date"),
                bucket("zero-string", "0"),
                bucket("calendar-rollover", "2026-02-30"),
                bucket("calendar-rollover-iso", "2026-02-30T10:00:00Z"),
                bucket("empty", ""),
                bucket("null", null),
                bucket("valid", "2026-10-21T15:16:04+01:00"),
              ],
            },
          ]),
        });
        const windows = (yield* probe).windows;
        expect(Object.fromEntries(windows.map((window) => [window.id, window.resetsAt]))).toEqual({
          "calendar-rollover": undefined,
          "calendar-rollover-iso": undefined,
          empty: undefined,
          epoch: undefined,
          garbage: undefined,
          null: undefined,
          valid: "2026-10-21T14:16:04.000Z",
          "year-one": undefined,
          "zero-string": undefined,
        });
        expect(windows.find((window) => window.id === "valid")?.label).toBe("5-hour");
      }),
    ),
  );

  it.effect("classifies the official eligibility rejection without claiming a sign-out", () =>
    run(
      Effect.gen(function* () {
        for (const code of [1, 0]) {
          const { probe } = yield* fixture({
            _tag: "exit",
            code,
            stdout: JSON.stringify({
              status: "ERROR",
              error: `Antigravity is not currently available in your location for ${SECRETS[0]}`,
              response: SECRETS[1],
              command: null,
            }),
            stderr: SECRETS[4],
          });
          const limits = yield* probe;
          expect(limits.unavailable).toEqual({
            reason: "probeFailed",
            message: ANTIGRAVITY_USAGE_MESSAGES.ineligible,
          });
          expectNoSecrets(limits);
        }
      }),
    ),
  );

  it.effect("classifies the official sign-in error", () =>
    run(
      Effect.gen(function* () {
        const { probe } = yield* fixture({
          _tag: "exit",
          code: 41,
          stdout: JSON.stringify({
            status: "ERROR",
            error: `Authentication required. Visit ${SECRETS[3]} as ${SECRETS[0]}`,
          }),
          stderr: SECRETS[2],
        });
        const limits = yield* probe;
        expect(limits.unavailable).toEqual({
          reason: "probeFailed",
          message: ANTIGRAVITY_USAGE_MESSAGES.signInRequired,
        });
        expectNoSecrets(limits);
      }),
    ),
  );

  it.effect("reports a generic failure for unknown errors and raw non-zero exits", () =>
    run(
      Effect.gen(function* () {
        for (const stdout of [
          JSON.stringify({ status: "ERROR", error: `boom ${SECRETS[1]}` }),
          `panic: ${SECRETS.join(" ")}`,
          "",
        ]) {
          const { probe } = yield* fixture({ _tag: "exit", code: 2, stdout, stderr: SECRETS[4] });
          const limits = yield* probe;
          expect(limits.windows).toEqual([]);
          expect(limits.unavailable?.message).toBe(
            "Antigravity usage command failed (exit 2). Check the official CLI for this account.",
          );
          expectNoSecrets(limits);
        }
      }),
    ),
  );

  it.effect("rejects malformed or unsuccessful output from a zero exit", () =>
    run(
      Effect.gen(function* () {
        const cases = [
          [`not json ${SECRETS[1]}`, ANTIGRAVITY_USAGE_MESSAGES.invalid],
          [
            JSON.stringify({ status: "SUCCESS", command: { name: "usage" } }),
            ANTIGRAVITY_USAGE_MESSAGES.invalid,
          ],
          [
            JSON.stringify({ status: "SUCCESS", command: null }),
            ANTIGRAVITY_USAGE_MESSAGES.invalid,
          ],
          [
            JSON.stringify({ status: "PENDING", command: { name: "usage", data: { groups: [] } } }),
            ANTIGRAVITY_USAGE_MESSAGES.notSuccessful,
          ],
        ] as const;
        for (const [stdout, message] of cases) {
          const { probe } = yield* fixture({ _tag: "exit", stdout });
          const limits = yield* probe;
          expect(limits.unavailable).toEqual({ reason: "probeFailed", message });
          expectNoSecrets(limits);
        }
      }),
    ),
  );

  it.effect("classifies a missing or unstartable executable without leaking the cause", () =>
    run(
      Effect.gen(function* () {
        const cases = [
          ["NotFound", ANTIGRAVITY_USAGE_MESSAGES.notFound],
          ["PermissionDenied", ANTIGRAVITY_USAGE_MESSAGES.permission],
          ["Unknown", ANTIGRAVITY_USAGE_MESSAGES.failed],
        ] as const;
        for (const [reason, message] of cases) {
          const { probe } = yield* fixture({ _tag: "spawnError", reason });
          const limits = yield* probe;
          expect(limits.unavailable).toEqual({ reason: "probeFailed", message });
          expectNoSecrets(limits);
        }
        const unresolved = yield* fixture(
          { _tag: "exit", stdout: officialUsage },
          { missingExecutable: true },
        );
        const limits = yield* unresolved.probe;
        expect(limits.unavailable?.message).toBe(ANTIGRAVITY_USAGE_MESSAGES.notFound);
        expect(unresolved.launches).toEqual([]);
        expectNoSecrets(limits);
      }),
    ),
  );

  it.effect("returns sign-in required while the CLI is waiting for input", () =>
    run(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const prompts = [
          `Authentication required. Please visit the URL to log in: ${SECRETS[3]}`,
          "Authentication required\n",
          "Authentication required",
          "Authentication required.",
        ];
        for (const stream of ["stdout", "stderr"] as const) {
          for (const prompt of prompts) {
            const released = yield* Deferred.make<void>();
            const { probe } = yield* fixture({
              _tag: "exit",
              [stream]: prompt,
              gate,
              released,
            });
            const limits = yield* probe;
            expect(yield* Deferred.isDone(released)).toBe(true);
            expect(limits.unavailable?.message).toBe(ANTIGRAVITY_USAGE_MESSAGES.signInRequired);
            expectNoSecrets(limits);
          }
        }
      }),
    ),
  );

  it.effect("stops after 18 seconds", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { probe, launches, started } = yield* fixture({ _tag: "hang" });
        const fiber = yield* probe.pipe(Effect.forkChild);
        yield* started;
        const home = launches[0]?.env?.HOME ?? "";
        expect(yield* fs.exists(home)).toBe(true);
        yield* TestClock.adjust("17 seconds");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("2 seconds");
        const limits = yield* Fiber.join(fiber);
        expect(limits.unavailable).toEqual({
          reason: "probeFailed",
          message: ANTIGRAVITY_USAGE_MESSAGES.timeout,
        });
        expect(yield* fs.exists(home)).toBe(false);
      }),
    ),
  );

  it.effect("cleans up the temporary home when the provider scope closes", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const { probe, launches, started } = yield* fixture({ _tag: "hang" }).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        const fiber = yield* probe.pipe(Effect.forkChild);
        yield* started;
        const home = launches[0]?.env?.HOME ?? "";
        expect(yield* fs.exists(home)).toBe(true);
        yield* Scope.close(scope, Exit.void);
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
        expect(yield* fs.exists(home)).toBe(false);
      }),
    ),
  );

  it.effect("caps stdout and stderr at 1 MB", () =>
    run(
      Effect.gen(function* () {
        for (const stream of ["stdout", "stderr"] as const) {
          const { probe } = yield* fixture({ _tag: "flood", stream });
          const limits = yield* probe;
          expect(limits.unavailable).toEqual({
            reason: "probeFailed",
            message: ANTIGRAVITY_USAGE_MESSAGES.outputLimit,
          });
        }
      }),
    ),
  );

  it.effect("never runs anything for non-personal authentication", () =>
    run(
      Effect.gen(function* () {
        const { probe, launches } = yield* fixture(
          { _tag: "exit", stdout: officialUsage },
          { authMethod: "oauth-business" },
        );
        const limits = yield* probe;
        expect(limits.unavailable?.reason).toBe("unsupported");
        expect(limits.credentialFingerprint).toBeUndefined();
        expect(launches).toEqual([]);
      }),
    ),
  );
});

describe("Antigravity usage cache", () => {
  it.effect("reuses a successful read for 30 minutes", () =>
    run(
      Effect.gen(function* () {
        const { probe, launches } = yield* fixture({ _tag: "exit", stdout: officialUsage });
        const first = yield* probe;
        yield* TestClock.adjust("29 minutes");
        expect(yield* probe).toBe(first);
        expect(launches).toHaveLength(1);
        yield* TestClock.adjust("1 minute");
        yield* probe;
        expect(launches).toHaveLength(2);
      }),
    ),
  );

  it.effect("honors an injected TTL", () =>
    run(
      Effect.gen(function* () {
        const { probe, launches } = yield* fixture(
          { _tag: "exit", stdout: officialUsage },
          { cacheTtlMs: 1_000 },
        );
        yield* probe;
        yield* probe;
        expect(launches).toHaveLength(1);
        yield* TestClock.adjust("1 second");
        yield* probe;
        expect(launches).toHaveLength(2);
      }),
    ),
  );

  it.effect("does not cache failures", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { probe, launches, setBehavior } = yield* fixture({ _tag: "exit", code: 255 });
        expect((yield* probe).unavailable?.reason).toBe("probeFailed");
        const home = launches[0]?.env?.HOME ?? "";
        expect(home).toBeTruthy();
        expect(yield* fs.exists(home)).toBe(false);
        setBehavior({ _tag: "exit", stdout: officialUsage });
        expect((yield* probe).windows).toHaveLength(4);
        expect(launches).toHaveLength(2);
      }),
    ),
  );

  it.effect("shares one in-flight read between concurrent callers", () =>
    run(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const { probe, launches, started } = yield* fixture({
          _tag: "exit",
          stdout: officialUsage,
          gate,
        });
        const fibers = yield* Effect.forEach([1, 2, 3], () =>
          probe.pipe(Effect.forkChild({ startImmediately: true })),
        );
        yield* started;
        expect(launches).toHaveLength(1);
        yield* Deferred.succeed(gate, undefined);
        const results = yield* Fiber.joinAll(fibers);
        expect(launches).toHaveLength(1);
        expect(new Set(results).size).toBe(1);
        expect(results[0]?.windows).toHaveLength(4);
      }),
    ),
  );

  it.effect("finishes a shared read when its first caller is interrupted", () =>
    run(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const { probe, launches } = yield* fixture({
          _tag: "exit",
          stdout: officialUsage,
          gate,
        });
        const first = yield* probe.pipe(Effect.forkChild({ startImmediately: true }));
        const second = yield* probe.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(gate, undefined);
        expect((yield* Fiber.join(second)).windows).toHaveLength(4);
        expect(launches).toHaveLength(1);
      }),
    ),
  );

  it.effect("clear drops the cached read", () =>
    run(
      Effect.gen(function* () {
        const { probe, clear, launches } = yield* fixture({ _tag: "exit", stdout: officialUsage });
        yield* probe;
        yield* clear;
        yield* probe;
        expect(launches).toHaveLength(2);
      }),
    ),
  );
});
