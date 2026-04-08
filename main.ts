import { Notice, Plugin } from "obsidian";
import { createFloatingMenuExtensions } from "./editor/floatingMenu";
import { createGhostExtensions } from "./editor/ghostText";
import { VectorDatabase } from "./rag/database";
import { VaultIndexer } from "./rag/indexer";
import {
	DEFAULT_SETTINGS,
	NoteAgentSettingTab,
	type NoteAgentSettings,
} from "./settings";
import { WorkerClient } from "./workerClient";

export default class NoteAgentPlugin extends Plugin {
	settings: NoteAgentSettings = DEFAULT_SETTINGS;
	readonly workerClient = new WorkerClient(() => this.resolveWorkerScriptUrl());
	readonly db = new VectorDatabase();
	private indexer: VaultIndexer | null = null;

	/** Alias for editor modules expecting `.worker`. */
	get worker(): WorkerClient {
		return this.workerClient;
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new NoteAgentSettingTab(this.app, this));

		const ok = this.workerClient.start();
		if (!ok) {
			new Notice(
				"Note Agent：无法启动后台 Worker。请确认使用桌面端且 worker.js 与 main.js 位于同一插件目录。",
				8000,
			);
		}

		this.indexer = new VaultIndexer(
			this.app.vault,
			this.db,
			this.workerClient,
			() => this.settings.aliyunApiKey.trim(),
			() => this.settings.embeddingModel,
		);
		this.indexer.start();
		this.indexer.scheduleFullReindex();

		for (const ext of createGhostExtensions(this)) {
			this.registerEditorExtension(ext);
		}
		this.registerEditorExtension(createFloatingMenuExtensions(this));
	}

	onunload(): void {
		this.indexer?.dispose();
		this.indexer = null;
		this.workerClient.terminate();
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/**
	 * Resolve worker.js to a file: URL (Electron / desktop Obsidian).
	 */
	private resolveWorkerScriptUrl(): string | null {
		try {
			const manifestDir = (this.manifest as { dir?: string }).dir;
			const normalizedConfig = this.app.vault.configDir.replace(/[/\\]+$/, "");
			const sep = normalizedConfig.includes("\\") ? "\\" : "/";
			const abs = manifestDir
				? `${manifestDir.replace(/[/\\]+$/, "")}${manifestDir.includes("\\") ? "\\" : "/"}worker.js`
				: `${normalizedConfig}${sep}plugins${sep}${this.manifest.id}${sep}worker.js`;
			const posix = abs.replace(/\\/g, "/");
			if (/^[A-Za-z]:\//.test(posix)) {
				return "file:///" + posix;
			}
			return "file://" + posix;
		} catch (e) {
			console.error("[Note Agent] resolveWorkerScriptUrl", e);
			return null;
		}
	}
}
