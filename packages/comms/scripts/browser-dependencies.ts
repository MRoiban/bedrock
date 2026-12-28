import type { BunPlugin } from "bun";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dir, "..");
// Local file-linked packages must share the app's React and Bedrock provider instances.
export default {
  name: "browser-dependencies",
  setup(build) {
    // Published UI bundles contain jsxDEV calls even in production builds.
    build.onResolve({ filter: /^react\/jsx-dev-runtime$/ }, () => ({
      path: resolve(root, "scripts/jsx-runtime.ts"),
    }));
    build.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?|bedrock\/(react|client))$/ }, args => ({
      path: realpathSync(Bun.resolveSync(args.path, root)),
    }));
  },
} satisfies BunPlugin;
