import type { ChatMessage, WorkerInbound, WorkerOutbound } from "./protocol";

type PendingEmbed = {
	kind: "embed";
	resolve: (v: number[][]) => void;
	reject: (e: Error) => void;
};

type PendingChat = {
	kind: "chat";
	resolve: (v: string) => void;
	reject: (e: Error) => void;
	buf: string;
	onDelta?: (chunk: string) => void;
};

type Pending = PendingEmbed | PendingChat;

export class WorkerClient {
	private worker: Worker | null = null;
	private readonly pending = new Map<string, Pending>();

	constructor(private readonly getWorkerUrl: () => string | null) {}

	start(): boolean {
		const url = this.getWorkerUrl();
		if (!url) {
			console.error("[Note Agent] Worker URL unavailable");
			return false;
		}
		try {
			this.worker = new Worker(url);
		} catch (e) {
			console.error("[Note Agent] Failed to start worker", e);
			return false;
		}
		this.worker.onmessage = (ev: MessageEvent<WorkerOutbound>) => {
			const m = ev.data;
			if (!m || typeof m !== "object") return;
			this.handleOutbound(m);
		};
		this.worker.onerror = (ev) => {
			console.error("[Note Agent] Worker error", ev.message);
		};
		return true;
	}

	terminate(): void {
		this.worker?.terminate();
		this.worker = null;
		this.pending.clear();
	}

	private post(msg: WorkerInbound): void {
		if (!this.worker) throw new Error("Worker not started");
		this.worker.postMessage(msg);
	}

	private handleOutbound(m: WorkerOutbound): void {
		switch (m.type) {
			case "pong":
				return;
			case "embed_ok": {
				const p = this.pending.get(m.id);
				if (p?.kind === "embed") {
					this.pending.delete(m.id);
					p.resolve(m.embeddings);
				}
				return;
			}
			case "embed_err": {
				const p = this.pending.get(m.id);
				if (p?.kind === "embed") {
					this.pending.delete(m.id);
					p.reject(new Error(m.error));
				}
				return;
			}
			case "chat_delta": {
				const p = this.pending.get(m.id);
				if (p?.kind === "chat") {
					p.buf += m.chunk;
					p.onDelta?.(m.chunk);
				}
				return;
			}
			case "chat_done": {
				const p = this.pending.get(m.id);
				if (p?.kind === "chat") {
					this.pending.delete(m.id);
					p.resolve(m.fullText);
				}
				return;
			}
			case "chat_err": {
				const p = this.pending.get(m.id);
				if (p?.kind === "chat") {
					this.pending.delete(m.id);
					p.reject(new Error(m.error));
				}
				return;
			}
			default:
				return;
		}
	}

	embed(args: { apiKey: string; model: string; texts: string[] }): Promise<number[][]> {
		const id = globalThis.crypto.randomUUID();
		return new Promise((resolve, reject) => {
			this.pending.set(id, { kind: "embed", resolve, reject });
			try {
				this.post({
					type: "embed",
					id,
					apiKey: args.apiKey,
					model: args.model,
					texts: args.texts,
				});
			} catch (e) {
				this.pending.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		});
	}

	chatStream(args: {
		apiKey: string;
		model: string;
		messages: ChatMessage[];
		stream: boolean;
		systemAugment?: string;
		onDelta?: (chunk: string) => void;
	}): Promise<string> {
		const id = globalThis.crypto.randomUUID();
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				kind: "chat",
				resolve,
				reject,
				buf: "",
				onDelta: args.onDelta,
			});
			try {
				this.post({
					type: "chat",
					id,
					apiKey: args.apiKey,
					model: args.model,
					messages: args.messages,
					stream: args.stream,
					systemAugment: args.systemAugment,
				});
			} catch (e) {
				this.pending.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		});
	}

	ghostComplete(args: {
		apiKey: string;
		model: string;
		prefix: string;
		suffix: string;
		stream: boolean;
		systemAugment?: string;
		onDelta?: (chunk: string) => void;
	}): Promise<string> {
		const id = globalThis.crypto.randomUUID();
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				kind: "chat",
				resolve,
				reject,
				buf: "",
				onDelta: args.onDelta,
			});
			try {
				this.post({
					type: "ghost_complete",
					id,
					apiKey: args.apiKey,
					model: args.model,
					prefix: args.prefix,
					suffix: args.suffix,
					stream: args.stream,
					systemAugment: args.systemAugment,
				});
			} catch (e) {
				this.pending.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		});
	}
}
