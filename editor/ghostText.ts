import { StateEffect, StateField, type Extension, type EditorState } from "@codemirror/state";
import {
	Decoration,
	EditorView,
	ViewPlugin,
	WidgetType,
	type DecorationSet,
	type ViewUpdate,
} from "@codemirror/view";
import { type App, TFile } from "obsidian";
import {
	buildGraphContextForFile,
	formatSystemAugment,
} from "../rag/context";
import type { NoteAgentSettings } from "../settings";
import type { VectorDatabase } from "../rag/database";
import type { WorkerClient } from "../workerClient";
import { sha256Hex } from "../util/hash";

/** Clears ghost or sets inline suggestion anchored at `pos`. */
export const setGhostEffect = StateEffect.define<{
	text: string | null;
	pos: number;
	seq: number;
} | null>();

interface GhostSlice {
	text: string | null;
	pos: number;
	seq: number;
}

const emptyGhost: GhostSlice = { text: null, pos: 0, seq: 0 };

const ghostField = StateField.define<GhostSlice>({
	create: () => emptyGhost,
	update(value, tr) {
		for (const e of tr.effects) {
			if (e.is(setGhostEffect)) {
				const v = e.value;
				if (v === null) return emptyGhost;
				return { text: v.text, pos: v.pos, seq: v.seq };
			}
		}
		if (tr.docChanged) return emptyGhost;
		if (!tr.startState.selection.eq(tr.state.selection)) {
			const head = tr.state.selection.main.head;
			if (value.text !== null && head !== value.pos) return emptyGhost;
		}
		return value;
	},
});

class GhostWidget extends WidgetType {
	constructor(readonly text: string) {
		super();
	}

	eq(other: GhostWidget): boolean {
		return other.text === this.text;
	}

	toDOM(): HTMLElement {
		const span = document.createElement("span");
		span.className = "note-agent-ghost";
		span.textContent = this.text;
		return span;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

function ghostDecorations(state: EditorState): DecorationSet {
	const g = state.field(ghostField);
	if (!g.text) return Decoration.none;
	const w = Decoration.widget({
		widget: new GhostWidget(g.text),
		side: 1,
	});
	return Decoration.set([w.range(g.pos)]);
}

const ghostDecorationExt = EditorView.decorations.compute([ghostField], (s) =>
	ghostDecorations(s),
);

export interface GhostHost {
	readonly app: App;
	readonly settings: NoteAgentSettings;
	readonly worker: WorkerClient;
	readonly db: VectorDatabase;
}

function tryAcceptGhost(view: EditorView): boolean {
	const g = view.state.field(ghostField);
	if (!g.text) return false;
	const head = view.state.selection.main.head;
	if (head !== g.pos) return false;
	view.dispatch({
		changes: { from: head, insert: g.text },
		selection: { anchor: head + g.text.length },
		effects: setGhostEffect.of(null),
		userEvent: "noteAgent.acceptGhost",
	});
	return true;
}

const ghostTabHandler = EditorView.domEventHandlers({
	keydown(event, view) {
		if (
			event.key !== "Tab" ||
			event.shiftKey ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey
		) {
			return false;
		}
		if (tryAcceptGhost(view)) {
			event.preventDefault();
			return true;
		}
		return false;
	},
});

function activeMarkdownFile(host: GhostHost): TFile | null {
	const ae = host.app.workspace.activeEditor;
	const f = ae?.file ?? host.app.workspace.getActiveFile();
	return f instanceof TFile && f.extension === "md" ? f : null;
}

export function createGhostExtensions(host: GhostHost): Extension[] {
	const plugin = ViewPlugin.fromClass(
		class {
			private timer: number | undefined;
			private reqSeq = 0;

			constructor(readonly view: EditorView) {}

			update(u: ViewUpdate): void {
				if (!host.settings.enableGhostText) {
					window.clearTimeout(this.timer);
					if (u.view.state.field(ghostField).text) {
						u.view.dispatch({ effects: setGhostEffect.of(null) });
					}
					return;
				}
				if (!host.settings.aliyunApiKey) return;

				if (u.docChanged || u.selectionSet) {
					window.clearTimeout(this.timer);
					if (u.docChanged && u.view.state.field(ghostField).text) {
						u.view.dispatch({ effects: setGhostEffect.of(null) });
					}
				}

				if (!u.docChanged && !u.selectionSet) return;

				const debounce = host.settings.ghostDebounceMs;
				window.clearTimeout(this.timer);
				this.timer = window.setTimeout(() => {
					void this.fire();
				}, debounce);
			}

			destroy(): void {
				window.clearTimeout(this.timer);
			}

			private async fire(): Promise<void> {
				if (!host.settings.enableGhostText || !host.settings.aliyunApiKey) return;
				const view = this.view;
				const state = view.state;
				const sel = state.selection.main;
				if (!sel.empty) return;

				const pos = sel.head;
				const prefix = state.doc.sliceString(0, pos);
				const suffix = state.doc.sliceString(pos, state.doc.length);
				if (prefix.trim().length < 2 && suffix.trim().length < 2) return;

				const file = activeMarkdownFile(host);
				if (!file) return;

				const seq = ++this.reqSeq;

				let systemAugment = "";
				let cacheKeyPayload = "";
				try {
					const bundle = await buildGraphContextForFile(
						host.app,
						file,
						host.settings.maxLinkSnippetChars,
					);
					const querySlice = prefix.slice(-800);
					let ragSnippets: string[] = [];
					if (host.settings.ragTopK > 0 && querySlice.trim().length > 20) {
						try {
							const emb = await host.worker.embed({
								apiKey: host.settings.aliyunApiKey,
								model: host.settings.embeddingModel,
								texts: [querySlice],
							});
							const v = emb[0];
							if (v?.length) {
								const hits = await host.db.searchSimilar(
									v,
									host.settings.ragTopK,
								);
								ragSnippets = hits.map((h) => h.text);
							}
						} catch {
							/* RAG optional */
						}
					}
					systemAugment = formatSystemAugment(bundle, ragSnippets);
					cacheKeyPayload = [
						host.settings.model,
						systemAugment,
						prefix.slice(-2000),
						suffix.slice(0, 800),
					].join("\n---\n");
				} catch (e) {
					console.error("[Note Agent] ghost context", e);
					return;
				}

				const hash = await sha256Hex(`ghost:${cacheKeyPayload}`);
				try {
					const cached = await host.db.getSemanticCache(hash);
					if (cached !== null && seq === this.reqSeq) {
						view.dispatch({
							effects: setGhostEffect.of({
								text: cached,
								pos,
								seq,
							}),
						});
						return;
					}
				} catch {
					/* cache miss path */
				}

				let acc = "";
				let finalText = "";
				try {
					finalText = await host.worker.ghostComplete({
						apiKey: host.settings.aliyunApiKey,
						model: host.settings.model,
						prefix,
						suffix,
						stream: true,
						systemAugment,
						onDelta: (chunk) => {
							acc += chunk;
							if (seq !== this.reqSeq) return;
							view.dispatch({
								effects: setGhostEffect.of({
									text: acc,
									pos,
									seq,
								}),
							});
						},
					});
				} catch (e) {
					console.error("[Note Agent] ghost complete", e);
					if (seq === this.reqSeq) {
						view.dispatch({ effects: setGhostEffect.of(null) });
					}
					return;
				}

				if (seq !== this.reqSeq) return;
				const trimmed = (finalText || acc).trim();
				if (!trimmed) {
					view.dispatch({ effects: setGhostEffect.of(null) });
					return;
				}
				view.dispatch({
					effects: setGhostEffect.of({
						text: trimmed,
						pos,
						seq,
					}),
				});
				try {
					await host.db.setSemanticCache(hash, trimmed);
				} catch {
					/* non-fatal */
				}
			}
		},
	);

	return [ghostField, ghostDecorationExt, ghostTabHandler, plugin];
}
