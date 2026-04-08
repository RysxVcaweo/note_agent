import { type TAbstractFile, TFile, Vault } from "obsidian";
import type { WorkerClient } from "../workerClient";
import { VectorDatabase, type VectorRecord } from "./database";

const CHUNK_MIN = 80;
const CHUNK_MAX = 1200;

function chunkMarkdown(text: string): string[] {
	const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	const out: string[] = [];
	let buf = "";
	const flush = () => {
		const t = buf.trim();
		if (t.length >= CHUNK_MIN) out.push(t);
		buf = "";
	};
	for (const p of paras) {
		if ((buf + "\n\n" + p).length > CHUNK_MAX) {
			flush();
			if (p.length > CHUNK_MAX) {
				for (let i = 0; i < p.length; i += CHUNK_MAX) {
					out.push(p.slice(i, i + CHUNK_MAX));
				}
			} else {
				buf = p;
			}
		} else {
			buf = buf ? buf + "\n\n" + p : p;
		}
	}
	flush();
	if (buf.trim().length > 0 && buf.trim().length < CHUNK_MIN) {
		const last = out.pop();
		out.push(last ? last + "\n\n" + buf.trim() : buf.trim());
	}
	return out.length > 0 ? out : text.trim() ? [text.trim().slice(0, CHUNK_MAX)] : [];
}

export class VaultIndexer {
	private debounceTimers = new Map<string, number>();
	private readonly debounceMs = 800;
	private disposed = false;

	constructor(
		private vault: Vault,
		private db: VectorDatabase,
		private worker: WorkerClient,
		private getApiKey: () => string,
		private getEmbedModel: () => string,
	) {}

	start(): void {
		this.vault.on("create", this.onCreateWrapped);
		this.vault.on("modify", this.onModifyWrapped);
		this.vault.on("delete", this.onDeleteWrapped);
		this.vault.on("rename", this.onRenameWrapped);
	}

	/** Debounced full-vault embedding pass (runs once shortly after plugin load). */
	scheduleFullReindex(): void {
		if (this.fullVaultTimer !== undefined) {
			window.clearTimeout(this.fullVaultTimer);
		}
		this.fullVaultTimer = window.setTimeout(() => {
			this.fullVaultTimer = undefined;
			void this.indexAllMarkdownFiles();
		}, 4000);
	}

	private fullVaultTimer: number | undefined;

	dispose(): void {
		this.disposed = true;
		if (this.fullVaultTimer !== undefined) {
			window.clearTimeout(this.fullVaultTimer);
			this.fullVaultTimer = undefined;
		}
		this.vault.off("create", this.onCreateWrapped);
		this.vault.off("modify", this.onModifyWrapped);
		this.vault.off("delete", this.onDeleteWrapped);
		this.vault.off("rename", this.onRenameWrapped);
		for (const t of this.debounceTimers.values()) {
			window.clearTimeout(t);
		}
		this.debounceTimers.clear();
	}

	private readonly onCreateWrapped = (f: unknown) => {
		const x = f as TAbstractFile;
		if (x instanceof TFile && x.extension === "md") {
			this.scheduleIndexFile(x);
		}
	};

	private readonly onModifyWrapped = (f: unknown) => {
		const x = f as TAbstractFile;
		if (x instanceof TFile && x.extension === "md") {
			this.scheduleIndexFile(x);
		}
	};

	private readonly onDeleteWrapped = (f: unknown) => {
		const x = f as TAbstractFile;
		if (x instanceof TFile && x.extension === "md") {
			void this.db.deleteByPath(x.path);
		}
	};

	private readonly onRenameWrapped = (f: unknown, oldPath: unknown) => {
		const x = f as TAbstractFile;
		const oldP = oldPath as string;
		if (x instanceof TFile && x.extension === "md") {
			void this.db.renamePath(oldP, x.path);
			this.scheduleIndexFile(x);
		}
	};

	private scheduleIndexFile(file: TFile): void {
		this.scheduleIndexPath(file.path);
	}

	private scheduleIndexPath(pathKey: string): void {
		const prev = this.debounceTimers.get(pathKey);
		if (prev !== undefined) window.clearTimeout(prev);
		const id = window.setTimeout(() => {
			this.debounceTimers.delete(pathKey);
			void this.indexSingleFileByPath(pathKey);
		}, this.debounceMs);
		this.debounceTimers.set(pathKey, id);
	}

	private async indexSingleFileByPath(pathKey: string): Promise<void> {
		if (this.disposed) return;
		const key = this.getApiKey();
		if (!key) return;
		const f = this.vault.getAbstractFileByPath(pathKey);
		if (!(f instanceof TFile)) return;
		await this.indexOneFile(f, key);
	}

	private async indexAllMarkdownFiles(): Promise<void> {
		if (this.disposed) return;
		const key = this.getApiKey();
		if (!key) return;
		const files = this.vault.getMarkdownFiles();
		for (const file of files) {
			if (this.disposed) return;
			await this.indexOneFile(file, key);
		}
	}

	private async indexOneFile(file: TFile, apiKey: string): Promise<void> {
		if (file.extension !== "md") return;
		try {
			const text = await this.vault.cachedRead(file);
			const chunks = chunkMarkdown(text);
			await this.db.deleteByPath(file.path);
			if (chunks.length === 0) return;

			let embeddings: number[][];
			try {
				embeddings = await this.worker.embed({
					apiKey,
					model: this.getEmbedModel(),
					texts: chunks,
				});
			} catch (e) {
				console.error("[Note Agent] embed failed", file.path, e);
				return;
			}

			if (embeddings.length !== chunks.length) {
				console.warn("[Note Agent] embed length mismatch", file.path);
				return;
			}

			const now = Date.now();
			const records: VectorRecord[] = chunks.map((c, i) => ({
				id: `${file.path}#${i}`,
				path: file.path,
				chunkIndex: i,
				text: c,
				embedding: embeddings[i] ?? [],
				updated: now,
			}));
			await this.db.putChunks(records);
		} catch (e) {
			console.error("[Note Agent] index file failed", file.path, e);
		}
	}
}
