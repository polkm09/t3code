import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const removeScratchDirectory = Effect.fn("ScratchDirectoryCleanup.remove")(
  function* (input: {
    readonly root: string;
    readonly directory: string;
    readonly livePaths: ReadonlyArray<string>;
    readonly projectPaths: ReadonlyArray<string>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!path.isAbsolute(input.directory)) return;
    if (input.directory.split(/[\\/]/).includes("..")) return;
    const directory = path.resolve(input.directory);
    const canonical = (value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => null));
    const root = yield* canonical(input.root);
    if (root === null) return;
    // Managed workspaces are direct children. Allow a configured alias for the root only.
    if (path.dirname(directory) !== path.resolve(input.root) && path.dirname(directory) !== root)
      return;
    const target = path.join(root, path.basename(directory));
    if ((yield* canonical(directory)) !== target) return;
    const resolveReference = Effect.fnUntraced(function* (value: string) {
      let cursor = path.resolve(value);
      const suffix: string[] = [];
      for (;;) {
        const resolved = yield* fs.realPath(cursor).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
        );
        if (resolved !== null) return path.join(resolved, ...suffix);
        const parent = path.dirname(cursor);
        if (parent === cursor) return path.resolve(value);
        suffix.unshift(path.basename(cursor));
        cursor = parent;
      }
    });
    const contains = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return (
        relative === "" ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
      );
    };
    for (const livePath of input.livePaths) {
      const resolved = yield* resolveReference(livePath);
      if (contains(target, resolved)) return;
    }
    for (const projectPath of input.projectPaths) {
      const resolved = yield* resolveReference(projectPath);
      if (contains(target, resolved) || contains(resolved, target)) return;
    }
    if ((yield* canonical(target)) !== target) return;
    const info = yield* fs.stat(target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (info?.type === "Directory") yield* fs.remove(target, { recursive: true, force: true });
  },
);

export const ScratchDirectoryCleanup = Context.Reference<
  (
    threadId: ThreadId,
  ) => Effect.Effect<
    void,
    | PlatformError.PlatformError
    | SqlError.SqlError
    | ProjectionStore.ProjectionStoreV2Error
    | ProjectStore.ProjectStoreV2Error
  >
>("t3/orchestration-v2/ScratchDirectoryCleanup", { defaultValue: () => () => Effect.void });

export const layer = Layer.effect(
  ScratchDirectoryCleanup,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    return Effect.fn("ScratchDirectoryCleanup.cleanupThread")(
      function* (threadId: ThreadId) {
        const thread = yield* projection.findThread(threadId);
        if (!thread?.deletedAt || !thread.worktreePath) return;
        if (!(yield* folders.isScratchProject(thread.projectId))) return;
        const root = Option.getOrUndefined(yield* folders.scratchRoot);
        if (root === undefined) return;
        const { threads, archivedThreads } = yield* projection.getShellSnapshot();
        const projectRows = yield* projects.list({ includeDeleted: true });
        yield* removeScratchDirectory({
          root,
          directory: thread.worktreePath,
          livePaths: [...threads, ...archivedThreads].flatMap((other) =>
            other.worktreePath === null ? [] : [other.worktreePath],
          ),
          projectPaths: projectRows
            .filter((project) => project.projectId !== thread.projectId)
            .map((project) => project.workspaceRoot),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      },
      // Keep project and thread writes out of the reference check and removal.
      sql.withTransaction,
    );
  }),
);
