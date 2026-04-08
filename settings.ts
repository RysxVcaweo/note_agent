import { App, PluginSettingTab, Setting } from "obsidian";
import type NoteAgentPlugin from "./main";

export type ChatModelId = "qwen-turbo" | "qwen-max";

export interface NoteAgentSettings {
	aliyunApiKey: string;
	/** Chat / completion model */
	model: ChatModelId;
	/** DashScope embedding model id */
	embeddingModel: string;
	enableGhostText: boolean;
	/** Debounce for ghost requests (ms) */
	ghostDebounceMs: number;
	/** Max characters of each backlink / forward link snippet injected into prompts */
	maxLinkSnippetChars: number;
	/** Top-K similar chunks from the local vector store to prepend as RAG context */
	ragTopK: number;
}

export const DEFAULT_SETTINGS: NoteAgentSettings = {
	aliyunApiKey: "",
	model: "qwen-turbo",
	embeddingModel: "text-embedding-v2",
	enableGhostText: true,
	ghostDebounceMs: 500,
	maxLinkSnippetChars: 2000,
	ragTopK: 6,
};

export class NoteAgentSettingTab extends PluginSettingTab {
	plugin: NoteAgentPlugin;

	constructor(app: App, plugin: NoteAgentPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Note Agent" });
		containerEl.createEl("p", {
			text: "阿里云 DashScope（通义千问）密钥保存在本插件的 data.json 中，请勿分享该文件。",
			cls: "setting-item-description",
		});

		new Setting(containerEl)
			.setName("Aliyun API Key")
			.setDesc("DashScope API Key（Bearer Token）")
			.addText((text) => {
				text.inputEl.type = "password";
				text.setPlaceholder("sk-…");
				text.setValue(this.plugin.settings.aliyunApiKey);
				text.onChange(async (v) => {
					this.plugin.settings.aliyunApiKey = v.trim();
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("对话 / 补全模型")
			.setDesc("用于幽灵补全与浮动菜单")
			.addDropdown((dd) => {
				dd.addOption("qwen-turbo", "qwen-turbo");
				dd.addOption("qwen-max", "qwen-max");
				dd.setValue(this.plugin.settings.model);
				dd.onChange(async (v) => {
					this.plugin.settings.model = v as ChatModelId;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("向量嵌入模型")
			.setDesc("用于库内 RAG 索引（DashScope 嵌入模型 id）")
			.addText((text) => {
				text.setValue(this.plugin.settings.embeddingModel);
				text.onChange(async (v) => {
					this.plugin.settings.embeddingModel = v.trim() || "text-embedding-v2";
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("启用幽灵补全")
			.setDesc("在光标处显示灰色内联建议，Tab 接受")
			.addToggle((t) => {
				t.setValue(this.plugin.settings.enableGhostText);
				t.onChange(async (v) => {
					this.plugin.settings.enableGhostText = v;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("幽灵补全防抖（毫秒）")
			.addSlider((s) => {
				s.setLimits(200, 2000, 50);
				s.setValue(this.plugin.settings.ghostDebounceMs);
				s.setDynamicTooltip();
				s.onChange(async (v) => {
					this.plugin.settings.ghostDebounceMs = v;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("链接上下文最大长度")
			.setDesc("入链 / 出链文件片段注入提示时的字符上限（单文件）")
			.addText((text) => {
				text.inputEl.type = "number";
				text.setValue(String(this.plugin.settings.maxLinkSnippetChars));
				text.onChange(async (v) => {
					const n = Math.max(200, parseInt(v, 10) || 2000);
					this.plugin.settings.maxLinkSnippetChars = n;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("RAG Top-K")
			.setDesc("从本地向量库检索的相似段落条数")
			.addText((text) => {
				text.inputEl.type = "number";
				text.setValue(String(this.plugin.settings.ragTopK));
				text.onChange(async (v) => {
					const n = Math.min(20, Math.max(0, parseInt(v, 10) || 6));
					this.plugin.settings.ragTopK = n;
					await this.plugin.saveSettings();
				});
			});
	}
}
