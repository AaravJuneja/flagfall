import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "flagfall",
		workersDev: false,
		previewUrls: false,
		observability: { enabled: false },
		domains: ["chess.squeakyfiddlepro.me"],
		compatibilityDate: "2026-12-07",
		entrypoint: "worker.js",
		env: {
			PUBLISH_TOKEN: bindings.secret(),
			FEED: bindings.durableObject({
				worker: "flagfall",
				exportName: "Feed",
			}),
			ANALYSIS: bindings.durableObject({
				worker: "flagfall",
				exportName: "AnalysisSession",
			}),
			SESSE_LIVE: bindings.durableObject({
				worker: "flagfall",
				exportName: "SesseLive",
			}),
			ASSETS: bindings.assets(),
		},
		exports: {
			Feed: exports.durableObject({
				storage: "sqlite",
			}),
			AnalysisSession: exports.durableObject({
				storage: "sqlite",
			}),
			SesseLive: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
