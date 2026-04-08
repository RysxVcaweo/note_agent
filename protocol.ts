/**
 * Shared main ↔ worker message contracts (no Obsidian imports).
 */

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
	role: ChatRole;
	content: string;
}

/** Requests sent from the main thread to the Web Worker */
export type WorkerInbound =
	| { type: "ping" }
	| {
			type: "embed";
			id: string;
			apiKey: string;
			model: string;
			texts: string[];
	  }
	| {
			type: "chat";
			id: string;
			apiKey: string;
			model: string;
			messages: ChatMessage[];
			stream: boolean;
			/** Extra system instructions (vault graph, wikilinks) */
			systemAugment?: string;
	  }
	| {
			type: "ghost_complete";
			id: string;
			apiKey: string;
			model: string;
			/** User-facing prefix + cursor context */
			prefix: string;
			suffix: string;
			stream: boolean;
			systemAugment?: string;
	  };

/** Responses / events from the worker back to the main thread */
export type WorkerOutbound =
	| { type: "pong" }
	| { type: "embed_ok"; id: string; embeddings: number[][] }
	| { type: "embed_err"; id: string; error: string }
	| { type: "chat_delta"; id: string; chunk: string }
	| { type: "chat_done"; id: string; fullText: string }
	| { type: "chat_err"; id: string; error: string };
