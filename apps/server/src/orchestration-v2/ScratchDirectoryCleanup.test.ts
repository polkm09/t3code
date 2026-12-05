import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { removeScratchDirectory } from "./ScratchDirectoryCleanup.ts";

it.layer(NodeServices.layer)("scratch directory cleanup", (it) => {
  it.effect("only removes an unreferenced managed folder and its generated files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-cleanup-" });
        const root = path.join(base, "scratch");
        const directory = path.join(root, "thread");
        const outside = path.join(base, "outside");
        const outsideNested = path.join(outside, "nested");
        const outsideVictim = path.join(outside, "victim");
        const scratchVictim = path.join(root, "victim");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.makeDirectory(outsideNested, { recursive: true });
        yield* fs.makeDirectory(outsideVictim, { recursive: true });
        yield* fs.makeDirectory(scratchVictim, { recursive: true });
        const generated = path.join(directory, "generated.txt");
        yield* fs.writeFileString(generated, "generated");
        const outsideVictimFile = path.join(outsideVictim, "keep.txt");
        yield* fs.writeFileString(outsideVictimFile, "keep-outside");
        const scratchVictimFile = path.join(scratchVictim, "keep.txt");
        yield* fs.writeFileString(scratchVictimFile, "keep-scratch");
        const escape = path.join(root, "escape");
        yield* fs.symlink(outside, escape);
        const nestedLink = path.join(root, "link");
        yield* fs.symlink(outsideNested, nestedLink);
        const sibling = path.join(root, "sibling");
        yield* fs.makeDirectory(sibling);
        const alias = path.join(base, "alias");
        yield* fs.symlink(directory, alias);

        for (const blocked of [
          { directory: root },
          { directory: outside },
          { directory: escape },
          { directory: `${nestedLink}${path.sep}..${path.sep}victim` },
          { directory, projectPaths: [directory] },
          { directory, projectPaths: [path.join(directory, "nested")] },
          { directory, livePaths: [alias] },
        ]) {
          yield* removeScratchDirectory({ root, livePaths: [], projectPaths: [], ...blocked });
          assert.isTrue(yield* fs.exists(generated));
          assert.isTrue(yield* fs.exists(outside));
          assert.isTrue(yield* fs.exists(outsideVictimFile));
          assert.isTrue(yield* fs.exists(scratchVictimFile));
        }

        yield* removeScratchDirectory({ root, directory, livePaths: [], projectPaths: [sibling] });
        assert.isFalse(yield* fs.exists(directory));
        assert.isTrue(yield* fs.exists(sibling));
      }),
    ),
  );
});
