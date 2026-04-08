import { openDB, type DBSchema, type IDBPDatabase } from "idb";

const DB_NAME = "note-agent-rag";
const DB_VERSION = 1;

export interface VectorRecord {
	/** Stable id: `${normalizedPath}#${chunkIndex}` */
	id: string;
	path: string;
	chunkIndex: number;
	text: string;
	embedding: number[];
	updated: number;
}

export interface SemanticCacheRecord {
	hash: string;
	response: string;
	created: number;
}

interface NoteAgentDBSchema extends DBSchema {
	vectors: {
		key: string;
		value: VectorRecord;
		indexes: { "by-path": string };
	};
	semantic_cache: {
		key: string;
		value: SemanticCacheRecord;
	};
}

let dbPromise: Promise<IDBPDatabase<NoteAgentDBSchema>> | null = null;

function getDB(): Promise<IDBPDatabase<NoteAgentDBSchema>> {
	if (!dbPromise) {
		dbPromise = openDB<NoteAgentDBSchema>(DB_NAME, DB_VERSION, {
			upgrade(db) {
				if (!db.objectStoreNames.contains("vectors")) {
					const vs = db.createObjectStore("vectors", { keyPath: "id" });
					vs.createIndex("by-path", "path");
				}
				if (!db.objectStoreNames.contains("semantic_cache")) {
					db.createObjectStore("semantic_cache", { keyPath: "hash" });
				}
			},
		});
	}
	return dbPromise;
}

/** Cosine similarity in [-1, 1] */
export function cosineSimilarity(a: number[], b: number[]): number {
	if (a.length !== b.length || a.length === 0) return 0;
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d === 0 ? 0 : dot / d;
}

export class VectorDatabase {
	async putChunks(records: VectorRecord[]): Promise<void> {
		if (records.length === 0) return;
		const db = await getDB();
		const tx = db.transaction("vectors", "readwrite");
		await Promise.all(records.map((r) => tx.store.put(r)));
		await tx.done;
	}

	async deleteByPath(path: string): Promise<void> {
		const db = await getDB();
		const tx = db.transaction("vectors", "readwrite");
		const idx = tx.store.index("by-path");
		let cursor = await idx.openCursor(IDBKeyRange.only(path));
		while (cursor) {
			await cursor.delete();
			cursor = await cursor.continue();
		}
		await tx.done;
	}

	async renamePath(oldPath: string, newPath: string): Promise<void> {
		const db = await getDB();
		const tx = db.transaction("vectors", "readwrite");
		const store = tx.store;
		const idx = store.index("by-path");
		const oldRows = await idx.getAll(IDBKeyRange.only(oldPath));
		for (const v of oldRows) {
			await store.delete(v.id);
		}
		for (const v of oldRows) {
			await store.put({
				...v,
				id: `${newPath}#${v.chunkIndex}`,
				path: newPath,
			});
		}
		await tx.done;
	}

	async getAllEmbeddings(): Promise<VectorRecord[]> {
		const db = await getDB();
		return db.getAll("vectors");
	}

	/** Return top-K chunk texts by cosine similarity (main thread; OK for modest vault sizes). */
	async searchSimilar(embedding: number[], topK: number): Promise<VectorRecord[]> {
		if (topK <= 0) return [];
		const all = await this.getAllEmbeddings();
		if (all.length === 0) return [];
		const scored = all
			.map((r) => ({ r, s: cosineSimilarity(embedding, r.embedding) }))
			.sort((a, b) => b.s - a.s)
			.slice(0, topK)
			.map((x) => x.r);
		return scored;
	}

	async getSemanticCache(hash: string): Promise<string | null> {
		const db = await getDB();
		const row = await db.get("semantic_cache", hash);
		return row?.response ?? null;
	}

	async setSemanticCache(hash: string, response: string): Promise<void> {
		const db = await getDB();
		const rec: SemanticCacheRecord = {
			hash,
			response,
			created: Date.now(),
		};
		await db.put("semantic_cache", rec);
	}
}
