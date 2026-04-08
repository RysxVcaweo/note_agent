/**
 * Web Worker: DashScope embeddings + chat (streaming SSE).
 * Runs off the UI thread; no Obsidian imports.
 */
import type {
	ChatMessage,
	WorkerInbound,
	WorkerOutbound,
} from "../protocol";

const CHAT_URL =
	"https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
const EMBED_URL =
	"https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding/text-embedding";

function post(out: WorkerOutbound): void {
	self.postMessage(out);
}

async function dashscopeEmbed(
	apiKey: string,
	model: string,
	texts: string[],
): Promise<number[][]> {
	const res = await fetch(EMBED_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model,
			input: { texts },
		}),
	});

	const raw = await res.text();
	if (!res.ok) {
		throw new Error(`Embedding HTTP ${res.status}: ${raw.slice(0, 500)}`);
	}

	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		throw new Error("Embedding: invalid JSON");
	}

	const out = json as {
		output?: {
			embeddings?: Array<{ embedding: number[]; text_index?: number }> | number[][];
		};
		message?: string;
	};

	if (out.message && typeof out.message === "string") {
		throw new Error(out.message);
	}

	const emb = out.output?.embeddings;
	if (!emb) {
		throw new Error("Embedding: missing output.embeddings");
	}

	if (Array.isArray(emb) && emb.length > 0 && Array.isArray(emb[0])) {
		return emb as number[][];
	}

	if (Array.isArray(emb) && emb.length > 0 && typeof emb[0] === "object") {
		const sorted = [...(emb as Array<{ embedding: number[]; text_index?: number }>)].sort(
			(a, b) => (a.text_index ?? 0) - (b.text_index ?? 0),
		);
		return sorted.map((e) => e.embedding);
	}

	throw new Error("Embedding: unrecognized response shape");
}

function mergeSystemAugment(
	messages: ChatMessage[],
	augment?: string,
): ChatMessage[] {
	if (!augment?.trim()) return messages;
	const first = messages[0];
	if (first?.role === "system") {
		return [
			{ role: "system", content: `${first.content}\n\n${augment.trim()}` },
			...messages.slice(1),
		];
	}
	return [{ role: "system", content: augment.trim() }, ...messages];
}

async function dashscopeChatStream(
	apiKey: string,
	model: string,
	messages: ChatMessage[],
	stream: boolean,
	systemAugment: string | undefined,
	id: string,
): Promise<string> {
	const merged = mergeSystemAugment(messages, systemAugment);
	const res = await fetch(CHAT_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model,
			messages: merged,
			stream,
		}),
	});

	if (!res.ok) {
		const t = await res.text();
		throw new Error(`Chat HTTP ${res.status}: ${t.slice(0, 800)}`);
	}

	if (!stream || !res.body) {
		const json = (await res.json()) as {
			choices?: Array<{ message?: { content?: string } }>;
			error?: { message?: string };
		};
		if (json.error?.message) throw new Error(json.error.message);
		const text = json.choices?.[0]?.message?.content ?? "";
		post({ type: "chat_done", id, fullText: text });
		return text;
	}

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let full = "";

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";

		for (const line of lines) {
			const s = line.trim();
			if (!s.startsWith("data:")) continue;
			const data = s.slice(5).trim();
			if (data === "[DONE]") {
				post({ type: "chat_done", id, fullText: full });
				return full;
			}
			let chunk: { choices?: Array<{ delta?: { content?: string } }> };
			try {
				chunk = JSON.parse(data) as {
					choices?: Array<{ delta?: { content?: string } }>;
				};
			} catch {
				continue;
			}
			const piece = chunk.choices?.[0]?.delta?.content ?? "";
			if (piece) {
				full += piece;
				post({ type: "chat_delta", id, chunk: piece });
			}
		}
	}

	post({ type: "chat_done", id, fullText: full });
	return full;
}

function buildGhostMessages(prefix: string, suffix: string): ChatMessage[] {
	const user = [
		"Continue the Obsidian note at the cursor position.",
		"",
		"Rules:",
		"- Return ONLY the text to insert at the cursor (no quotes, no markdown fences).",
		"- Use [[wikilinks]] when referring to vault concepts when appropriate.",
		"",
		"--- Text before cursor ---",
		prefix,
		"",
		"--- Text after cursor (context only; do not repeat verbatim) ---",
		suffix,
	].join("\n");

	return [
		{
			role: "user",
			content: user,
		},
	];
}

self.onmessage = async (ev: MessageEvent<WorkerInbound>) => {
	const msg = ev.data;
	if (!msg || typeof msg !== "object") return;

	try {
		switch (msg.type) {
			case "ping":
				post({ type: "pong" });
				return;

			case "embed": {
				try {
					const vectors = await dashscopeEmbed(
						msg.apiKey,
						msg.model,
						msg.texts,
					);
					post({ type: "embed_ok", id: msg.id, embeddings: vectors });
				} catch (e) {
					post({
						type: "embed_err",
						id: msg.id,
						error: e instanceof Error ? e.message : String(e),
					});
				}
				return;
			}

			case "chat": {
				try {
					await dashscopeChatStream(
						msg.apiKey,
						msg.model,
						msg.messages,
						msg.stream,
						msg.systemAugment,
						msg.id,
					);
				} catch (e) {
					post({
						type: "chat_err",
						id: msg.id,
						error: e instanceof Error ? e.message : String(e),
					});
				}
				return;
			}

			case "ghost_complete": {
				const messages = buildGhostMessages(msg.prefix, msg.suffix);
				try {
					await dashscopeChatStream(
						msg.apiKey,
						msg.model,
						messages,
						msg.stream,
						msg.systemAugment,
						msg.id,
					);
				} catch (e) {
					post({
						type: "chat_err",
						id: msg.id,
						error: e instanceof Error ? e.message : String(e),
					});
				}
				return;
			}

			default:
				return;
		}
	} catch (e) {
		console.error("[Note Agent worker]", e);
	}
};
