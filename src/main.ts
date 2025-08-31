import { Editor, FrontMatterInfo, MarkdownView, Notice, Plugin, Workspace, TFile, Vault, getFrontMatterInfo, TFolder, TAbstractFile, parseFrontMatterTags } from 'obsidian';

import { LLM } from "./llm";
import { ModelService } from './model-service';
import { AiTaggerSettings } from "./settings";
import { AiTaggerSettingTab } from "./settings-tab";
import { convertTagsToLowerCase } from "./utils";
import * as dotenv from 'dotenv';

const DEFAULT_SETTINGS: Partial<AiTaggerSettings> = {
	model: 'gpt-4o-mini',
	lowerCaseMode: false,
	insertionPoint: 'Frontmatter'
}

export default class AiTagger extends Plugin {
	settings: AiTaggerSettings;
	llm: LLM | null = null;

	async initializeLlm() {
		// Get model configuration
		const settings = this.settings;
		const modelConfig = ModelService.getModelById(settings.model);
		const apiKey = ModelService.getApiKey(settings, modelConfig.provider);

		// Validate API key existence
		if ((!apiKey || typeof apiKey !== "string") && modelConfig.provider !== "ollama") {
			new Notice(`Please set your ${modelConfig.company} API key in the plugin settings.`);
			throw new Error(`Please set your ${modelConfig.company} API key in the plugin settings.`);
		}

		try {
			this.llm = await LLM.initialize(
				settings.model,
				apiKey,
				this,
				settings.useCustomBaseUrl ? settings.customBaseUrl : null
			);
		} catch (error) {
			new Notice(`Failed to initialize ${modelConfig.company} model: ${error.message}`);
			throw new Error(`Failed to initialize ${modelConfig.company} model: ${error.message}`);
		}
	}

	// this function retrieves data from disk
	async loadSettings() {
		// Object.assign() is a JavaScript function that copies all properties from one object to another.
		// Any properties that are returned by loadData() override the properties in DEFAULT_SETTINGS.
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		const basePath = (this.app.vault.adapter as any).basePath;
		const pluginId = 'obsidian-ai-tagger'; // replace with your actual plugin ID

		dotenv.config({
			path: `${basePath}/.obsidian/plugins/${pluginId}/.env`,
			debug: true // temporarily set to true to see debug output
		});

		// You might want to verify the path is correct
		console.log('Env file path:', `${basePath}/.obsidian/plugins/${pluginId}/.env`);
	}

	// this function retrieves store data on the disk
	async saveSettings() {
		// loadData() and saveData() provide an easy way to store and retrieve data from disk.
		await this.saveData(this.settings);
		// Reinitialize LLM when settings change
		try {
			await this.initializeLlm();
		} catch (error) {
			console.error('Error reinitializing LLM:', error);
			new Notice('Failed to reinitialize LLM. Please check your settings and API keys.');
		}
	}

	private insertTagsIntoFrontmatter(file: TFile, generatedTags: string[]) {
		this.app.fileManager.processFrontMatter(file, frontmatter => {
			if (!frontmatter["tags"]) {
				frontmatter["tags"] = generatedTags;
			} else {
				frontmatter["tags"].push(...generatedTags);
			}
		});
	}

	private formatTagsForBody(tags: string[]): string {
		const formatted = tags
			.map(t => t?.toString?.() ?? '')
			.map(t => t.trim())
			.filter(t => t.length > 0)
			.map(t => t.startsWith('#') ? t : `#${t}`);
		return formatted.join(' ');
	}

	private insertTagsAtCursor(file: TFile, tags: string[], editor?: Editor): boolean {
		if (!editor) {
			return false;
		}

		const insertion = this.formatTagsForBody(tags);
		const cursor = editor.getCursor();
		editor.replaceRange(insertion, cursor);
		return true;
	}

	async tagText(currentFile: TFile, text: string, editor?: Editor) {
		// notify user that we are generating tags
		new Notice("Generating tags...");
		console.info("Generating tags...");

		// contentStart will return 0 if the text does not include frontmatter
		let { contentStart }: FrontMatterInfo = getFrontMatterInfo(text);

		// get contents of document excluding frontmatter
		let content: string = text.substring(contentStart);
		console.debug("Content:", content.substring(0, 30) + "...")

		try {
			if (!this.llm) {
				await this.initializeLlm();
			}

			// Get existing tags using parseFrontMatterTags
			const existingTags: string[] = parseFrontMatterTags(this.app.metadataCache.getFileCache(currentFile)?.frontmatter) || [];
			console.debug("Existing Tags:", existingTags);

			// generate tags for the document using an LLM
			let generatedTags: string[] = await this.llm!.generateTags(content, existingTags);
			// const generatedTags: string[] = ["#tag1", "#tag2"];
			console.debug("Generated Tags:", generatedTags);

			if (this.settings.lowerCaseMode === true) {
				generatedTags = convertTagsToLowerCase(generatedTags);
			}

			// Insert tags based on user preference
			if (this.settings.insertionPoint === 'Cursor') {
				const inserted = this.insertTagsAtCursor(currentFile, generatedTags, editor);
				if (!inserted) {
					// Fallback to frontmatter when no editor is available
					this.insertTagsIntoFrontmatter(currentFile, generatedTags);
					new Notice('No active editor found. Inserted tags into frontmatter instead.');
				}
			} else {
				// Default/frontmatter insertion
				this.insertTagsIntoFrontmatter(currentFile, generatedTags);
			}
		} catch (error) {
			console.error('Error in tagText():', error);
			new Notice(error.message);
		}
	}

	async tagFileOrFolder(abstractFile: TAbstractFile) {
		if (abstractFile instanceof TFile) {
			const fileContents = await abstractFile.vault.read(abstractFile);
			await this.tagText(abstractFile, fileContents);
		} else if (abstractFile instanceof TFolder) {
			for (const child of abstractFile.children) {
				await this.tagFileOrFolder(child);
			}
		}
	}

	async onload() {
		// load settings on plugin load
		await this.loadSettings();

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new AiTaggerSettingTab(this.app, this));

		// initialize LLM
		try {
			// To ensure the plugin remains functional even if an error occurs,
			// we use a try-catch block to handle potential errors gracefully.
			await this.initializeLlm();
		} catch (error) {
			console.error('Error initializing LLM:', error);
			new Notice('Failed to initialize LLM. Please check your settings and API keys.');
		}

		// This creates an icon in the left ribbon.
		this.addRibbonIcon('wand-2', 'Generate tags!', async () => {
			// Called when the user clicks the icon.

			try {
				const workspace: Workspace = this.app.workspace
				const markdownView: MarkdownView | null = workspace.getActiveViewOfType(MarkdownView);
				const currentFile: TFile | null = workspace.getActiveFile();
				if (markdownView !== null && currentFile !== null) {
					// get current document as a string
					let fileContents: string = markdownView.editor.getValue();
					this.tagText(currentFile, fileContents, markdownView.editor);
				} else {
					const message = "Open and select a document to use the AI Tagger"
					new Notice(message);
					console.info(message);
				}
			} catch (error) {
				new Notice(error.message);
				console.error('Error while generating tags:', error);
			}
		});


		// this adds an editor command that can generate tags for the current selection
		this.addCommand({
			id: 'generate-tags',
			name: 'Generate tags',
			editorCallback: async (editor: Editor, view: MarkdownView) => {

				try {
					// get current selection as a string
					let selection: string = editor.getSelection();
					const currentFile: TFile | null = this.app.workspace.getActiveFile();

					if (currentFile !== null) {
						if (selection === "") {
							// if selection is empty, use the entire document
							let fileContents: string = editor.getValue();
							this.tagText(currentFile, fileContents, editor);
						} else {
							this.tagText(currentFile, selection, editor);
						}
					}
				} catch (error) {
					new Notice(error.message);
					console.error('Error while generating tags:', error);
				}
			}
		});

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file, source, leaf) => {
				menu.addItem((item) => {
					item
						.setTitle('Generate tags 🪄')
						.setIcon('wand-2')
						.onClick(async () => {
							await this.tagFileOrFolder(file);
						});
				});
			})
		);

		this.registerEvent(
			this.app.workspace.on('files-menu', (menu, files, source, leaf) => {
				menu.addItem((item) => {
					item
						.setTitle('Generate tags 🪄')
						.setIcon('wand-2')
						.onClick(async () => {
							for (const file of files) {
								await this.tagFileOrFolder(file);
							}
						});
				});
			})
		);
	}

	onunload() {

	}
}
