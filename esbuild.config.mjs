/**
 * Dual-bundle build for Obsidian:
 * - main.js: plugin entry (obsidian is external — provided by the host app)
 * - worker.js: Web Worker bundle (self-contained IIFE for new Worker(url))
 */
import * as esbuild from "esbuild";

const production = process.argv[2] === "production";

/** @type {esbuild.BuildOptions} */
const shared = {
	bundle: true,
	platform: "browser",
	target: "es2020",
	logLevel: "info",
	sourcemap: production ? false : "inline",
	minify: production,
};

async function run() {
	const mainCtx = await esbuild.context({
		...shared,
		entryPoints: ["main.ts"],
		outfile: "main.js",
		format: "cjs",
		external: ["obsidian"],
	});

	const workerCtx = await esbuild.context({
		...shared,
		entryPoints: ["worker/worker.ts"],
		outfile: "worker.js",
		format: "iife",
	});

	if (production) {
		await mainCtx.rebuild();
		await workerCtx.rebuild();
		await mainCtx.dispose();
		await workerCtx.dispose();
		process.exit(0);
	}

	await mainCtx.watch();
	await workerCtx.watch();
	console.log("[esbuild] watching main.ts + worker/worker.ts → main.js, worker.js");
}

run().catch((err) => {
	console.error(err);
	process.exit(1);
});
