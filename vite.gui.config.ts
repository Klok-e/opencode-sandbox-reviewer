import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig, type PluginOption } from "vite-plus";

// The desktop app's GUI part (`./gui-experimental`): one CommonJS bundle with
// Solid JSX compiled, built by `vp build --config vite.gui.config.ts`. The
// preset is typed against upstream Vite, which Vite+'s core stands in for.
export default defineConfig({ plugins: gui() as unknown as PluginOption[] });
