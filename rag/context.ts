import { type App, TFile } from "obsidian";

export interface LinkContextBundle {
	/** One line per concept for system prompt injection */
	vaultConceptsLine: string;
	inlinkSnippets: string[];
	outlinkSnippets: string[];
	currentFilePath: string;
}

function truncate(s: string, max: number): string {
	if (s.length <= max) return s;
	return s.slice(0, max) + "\n…(truncated)";
}

/**
 * Build a compact list of vault note titles + aliases for wikilink auto-weaving hints.
 */
export function buildVaultConceptsLine(app: App, maxItems = 400): string {
	const files = app.vault.getMarkdownFiles();
	const parts: string[] = [];
	let n = 0;
	for (const f of files) {
		if (n >= maxItems) break;
		const meta = app.metadataCache.getFileCache(f);
		const base = f.basename;
		parts.push(base);
		n++;
		const aliases = meta?.frontmatter;
		const a = aliases && typeof aliases === "object" ? (aliases as Record<string, unknown>)["aliases"] : undefined;
		if (Array.isArray(a)) {
			for (const x of a) {
				if (typeof x === "string" && x.trim()) parts.push(`${base} (alias: ${x.trim()})`);
			}
		} else if (typeof a === "string" && a.trim()) {
			parts.push(`${base} (alias: ${a.trim()})`);
		}
	}
	return parts.length ? parts.join("; ") : "(empty vault)";
}

/**
 * Resolve backlinks and resolved wikilinks for the active note; read truncated snippets.
 */
export async function buildGraphContextForFile(
	app: App,
	file: TFile,
	maxSnippetChars: number,
): Promise<LinkContextBundle> {
	const vaultConceptsLine = buildVaultConceptsLine(app);
	const inlinkSnippets: string[] = [];
	const outlinkSnippets: string[] = [];

	const backPaths: string[] = [];
	for (const [srcPath, dests] of Object.entries(
		app.metadataCache.resolvedLinks,
	)) {
		if (dests[file.path]) {
			backPaths.push(srcPath);
		}
	}
	for (const srcPath of backPaths) {
		const src = app.vault.getAbstractFileByPath(srcPath);
		if (!(src instanceof TFile)) continue;
		try {
			const text = await app.vault.cachedRead(src);
			inlinkSnippets.push(
				`[[${src.basename}]] (backlink to current):\n${truncate(text, maxSnippetChars)}`,
			);
		} catch {
			/* skip unreadable */
		}
	}

	const cache = app.metadataCache.getFileCache(file);
	const links = cache?.links ?? [];
	const seen = new Set<string>();
	for (const link of links) {
		const path = link.link;
		if (!path || seen.has(path)) continue;
		seen.add(path);
		const tf = app.metadataCache.getFirstLinkpathDest(path, file.path);
		if (!(tf instanceof TFile)) continue;
		try {
			const text = await app.vault.cachedRead(tf);
			outlinkSnippets.push(
				`[[${tf.basename}]] (outlink from current):\n${truncate(text, maxSnippetChars)}`,
			);
		} catch {
			/* skip */
		}
	}

	return {
		vaultConceptsLine,
		inlinkSnippets,
		outlinkSnippets,
		currentFilePath: file.path,
	};
}

export function formatSystemAugment(bundle: LinkContextBundle, ragSnippets: string[]): string {
	const rag =
		ragSnippets.length > 0
			? `\nRelevant vault excerpts (RAG):\n${ragSnippets.map((s, i) => `(${i + 1}) ${s}`).join("\n---\n")}\n`
			: "";
	const inc =
		bundle.inlinkSnippets.length > 0
			? `\nFiles linking to this note (inlinks):\n${bundle.inlinkSnippets.join("\n---\n")}\n`
			: "";
	const outc =
		bundle.outlinkSnippets.length > 0
			? `\nNotes this file links to (outlinks):\n${bundle.outlinkSnippets.join("\n---\n")}\n`
			: "";

	return [
		"You are writing inside an Obsidian vault.",
		`The vault contains these core concepts (titles / aliases): ${bundle.vaultConceptsLine}`,
		"Whenever you mention one of these concepts, wrap it in double square brackets like [[Concept]].",
		"Prefer existing note titles for [[links]] when possible.",
		rag,
		inc,
		outc,
	].join("\n");
}
