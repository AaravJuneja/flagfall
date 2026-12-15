import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	build: {
		command: "bun run build",
	},
	assetsDirectory: "web",
});
