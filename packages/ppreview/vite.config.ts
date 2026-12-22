import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const pkg = JSON.parse(readFileSync("./package.json", "utf-8"));

export default defineConfig({
  test: {
    coverage: {
      // Test helpers are not production code
      exclude: ["test/**", "*.config.ts", "dist/**"],
      // A floor, not a target. Set just under the current numbers so a drop
      // fails CI while an improvement does not. Raise them when coverage
      // rises — two untested parsers, loadProjectList and routePath, each
      // hid a bug for nine releases, which is what this is here to prevent.
      thresholds: {
        statements: 75,
        branches: 70,
        functions: 70,
        lines: 75,
      },
    },
  },
  define: {
    __VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      // A workspace package, bundled from its source: the agent gets no new
      // runtime dependency, and neither the tests nor the build need its dist
      "ppreview-protocol": fileURLToPath(new URL("../ppreview-protocol/src/index.ts", import.meta.url)),
    },
  },
  build: {
    lib: {
      // `cli` imports the agent lazily (`ppreview agent`), so the agent code
      // lands in its own chunks and `ppreview deploy` never loads it
      entry: {
        index: "./src/index.ts",
        cli: "./src/cli.ts",
        agent: "./src/agent/index.ts",
      },
      formats: ["es"],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      external: [
        ...builtinModules,
        ...builtinModules.map((m) => `node:${m}`),
        ...Object.keys(pkg.dependencies ?? {}),
      ],
    },
    target: "node24",
    minify: false,
    sourcemap: true,
  },
});
