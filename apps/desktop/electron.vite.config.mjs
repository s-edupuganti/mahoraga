import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import tsconfigPaths from "vite-tsconfig-paths";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = __dirname;
const pathsProject = path.resolve(projectRoot, "tsconfig.paths.json");
const devPort = Number(process.env.PI_APP_DEV_PORT ?? "5173");

function builtFrom() {
  try {
    return execFileSync("git", ["describe", "--always", "--dirty", "--exclude", "*"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

// Set for the packaged app that tests work from outside; see "Test builds" in README.md.
const isTestBuild = process.env.MAHORAGA_TEST_BUILD === "1";

/** Leaves the kind beside the code it belongs to. electron-builder puts it in the package. */
const writeBuildKind = {
  name: "build-kind",
  generateBundle() {
    const source = `${isTestBuild ? "test" : "normal"}\n`;
    this.emitFile({ type: "asset", fileName: "build-kind.txt", source });
  },
};

export default defineConfig(({ command }) => {
  const cleanOutputs = command === "build";

  return {
    main: {
      define: {
        __MAHORAGA_BUILD__: JSON.stringify(builtFrom()),
        __MAHORAGA_TEST_BUILD__: JSON.stringify(isTestBuild),
      },
      plugins: [tsconfigPaths({ projects: [pathsProject] }), writeBuildKind],
      build: {
        outDir: "out/main",
        externalizeDeps: { exclude: ["@earendil-works/chord", "@pi-gui/extension-ui"] },
        emptyOutDir: cleanOutputs,
        rollupOptions: {
          input: {
            main: path.resolve(projectRoot, "electron/main.ts"),
            "thread-search-process": path.resolve(
              projectRoot,
              "electron/thread-search/thread-search-process.ts",
            ),
          },
        },
      },
    },
    preload: {
      plugins: [tsconfigPaths({ projects: [pathsProject] })],
      build: {
        outDir: "out/preload",
        emptyOutDir: cleanOutputs,
        rollupOptions: {
          input: {
            preload: path.resolve(projectRoot, "electron/preload.ts"),
          },
        },
      },
    },
    renderer: {
      root: projectRoot,
      base: "./",
      plugins: [react(), tsconfigPaths({ projects: [pathsProject] })],
      server: {
        port: devPort,
        strictPort: true,
      },
      build: {
        outDir: "out/renderer",
        emptyOutDir: true,
        rollupOptions: {
          input: {
            index: path.resolve(projectRoot, "index.html"),
            "screen-bar": path.resolve(projectRoot, "screen-bar.html"),
          },
        },
      },
    },
  };
});
