import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type App, TFile } from "obsidian";
import {
	buildGraphContextForFile,
	formatSystemAugment,
} from "../rag/context";
import type { NoteAgentSettings } from "../settings";
import type { VectorDatabase } from "../rag/database";
import type { WorkerClient } from "../workerClient";
import type { ChatMessage } from "../protocol";
import { sha256Hex } from "../util/hash";

export interface FloatingHost {
	readonly app: App;
	readonly settings: NoteAgentSettings;
	readonly worker: WorkerClient;
	readonly db: VectorDatabase;
}

function activeMarkdownFile(host: FloatingHost): TFile | null {
	const ae = host.app.workspace.activeEditor;
	const f = ae?.file ?? host.app.workspace.getActiveFile();
	return f instanceof TFile && f.extension === "md" ? f : null;
}

type MenuAction = "explain" | "refactor" | "addTypes";

function instructionFor(action: MenuAction, selection: string): string {
	switch (action) {
		case "explain":
			return `Explain the following text clearly and concisely (Markdown ok). Use [[wikilinks]] for vault concepts when relevant.\n\n---\n${selection}\n---`;
		case "refactor":
			return `Refactor the following text for clarity and structure. Return ONLY the replacement text (no fences). Preserve meaning. Use [[wikilinks]] when referencing vault concepts.\n\n---\n${selection}\n---`;
		case "addTypes":
			return `Add TypeScript-style type annotations or interfaces where helpful. Return ONLY the replacement text (no fences). Use [[wikilinks]] for vault concepts if mentioned.\n\n---\n${selection}\n---`;
		default:
			return selection;
	}
}

export function createFloatingMenuExtensions(host: FloatingHost) {
	return ViewPlugin.fromClass(
		class {
			private root: HTMLDivElement | null = null;
			private hideTimer: number | undefined;

			constructor(readonly view: EditorView) {
				this.ensureRoot();
			}

			update(u: ViewUpdate): void {
				if (!host.settings.aliyunApiKey) {
					this.hide();
					return;
				}
				if (!u.selectionSet && !u.docChanged && !u.geometryChanged) return;

				const sel = u.state.selection.main;
				if (sel.empty) {
					this.hide();
					return;
				}

				const from = Math.min(sel.from, sel.to);
				const to = Math.max(sel.from, sel.to);
				const text = u.state.doc.sliceString(from, to);
				if (!text.trim()) {
					this.hide();
					return;
				}

				const coords = u.view.coordsAtPos(to);
				if (!coords) {
					this.hide();
					return;
				}

				this.renderAt(coords.left, coords.top, from, to, text);
			}

			destroy(): void {
				this.hide();
				if (this.root?.parentElement) {
					this.root.remove();
				}
				this.root = null;
				window.clearTimeout(this.hideTimer);
			}

			private ensureRoot(): void {
				if (this.root) return;
				const el = document.createElement("div");
				el.className = "note-agent-float-menu";
				el.style.display = "none";
				document.body.appendChild(el);
				this.root = el;
			}

			private hide(): void {
				if (this.root) this.root.style.display = "none";
			}

			private renderAt(
				x: number,
				y: number,
				selFrom: number,
				selTo: number,
				selection: string,
			): void {
				this.ensureRoot();
				const root = this.root!;
				root.innerHTML = "";
				root.style.display = "flex";
				root.style.left = `${Math.round(x + 8)}px`;
				root.style.top = `${Math.round(y + 8)}px`;

				const mkBtn = (label: string, action: MenuAction) => {
					const b = document.createElement("button");
					b.type = "button";
					b.className = "note-agent-float-btn";
					b.textContent = label;
					b.addEventListener("click", (ev) => {
						ev.preventDefault();
						ev.stopPropagation();
						void this.runAction(action, selFrom, selTo, selection);
					});
					root.appendChild(b);
				};

				mkBtn("Explain", "explain");
				mkBtn("Refactor", "refactor");
				mkBtn("Add Types", "addTypes");
			}

			private async runAction(
				action: MenuAction,
				selFrom: number,
				selTo: number,
				selection: string,
			): Promise<void> {
				if (!host.settings.aliyunApiKey) return;
				const file = activeMarkdownFile(host);
				if (!file) return;

				const view = this.view;
				let systemAugment = "";
				let cachePayload = "";
				try {
					const bundle = await buildGraphContextForFile(
						host.app,
						file,
						host.settings.maxLinkSnippetChars,
					);
					let ragSnippets: string[] = [];
					if (host.settings.ragTopK > 0) {
						try {
							const emb = await host.worker.embed({
								apiKey: host.settings.aliyunApiKey,
								model: host.settings.embeddingModel,
								texts: [selection.slice(0, 1200)],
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
							/* optional */
						}
					}
					systemAugment = formatSystemAugment(bundle, ragSnippets);
					cachePayload = [
						action,
						host.settings.model,
						systemAugment,
						selection,
					].join("\n---\n");
				} catch (e) {
					console.error("[Note Agent] menu context", e);
					return;
				}

				const hash = await sha256Hex(`menu:${cachePayload}`);
				try {
					const hit = await host.db.getSemanticCache(hash);
					if (hit !== null) {
						view.dispatch({
							changes: { from: selFrom, to: selTo, insert: hit },
						});
						this.hide();
						return;
					}
				} catch {
					/* continue */
				}

				const user = instructionFor(action, selection);
				const messages: ChatMessage[] = [{ role: "user", content: user }];

				let acc = "";
				let anchor = selFrom;
				let end = selTo;
				try {
					await host.worker.chatStream({
						apiKey: host.settings.aliyunApiKey,
						model: host.settings.model,
						messages,
						stream: true,
						systemAugment,
						onDelta: (chunk) => {
							acc += chunk;
							view.dispatch({
								changes: { from: anchor, to: end, insert: acc },
							});
							end = anchor + acc.length;
						},
					});
				} catch (e) {
					console.error("[Note Agent] menu chat", e);
					return;
				}

				try {
					await host.db.setSemanticCache(hash, acc);
				} catch {
					/* ignore */
				}
				this.hide();
			}
		},
	);
}
