const { Modal, Notice, Plugin, PluginSettingTab, Setting, normalizePath } = require("obsidian");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { nativeImage, shell } = require("electron");

const { generateChemistryReport } = require('./report-generator.js');
const { selectNotes } = require('../shared/obsidian/dataview-select.js');

const DEFAULT_TEXT_FORMULA = `Product **[[num_in_article]]** was synthesized by the general procedure [[procedure]] ([[scale]] mmol scale). Eluent for chromatography: [[eluent]]. [[state]] ([[mass]] mg, [[yield]]).
[[HNMR]]; [[CNMR]]; [[HRMS]].`;

const DEFAULT_SETTINGS = {
  folderPath: "Journal",
  outputFolder: "Report",
  imageFolder: "Files",
  // no built-in values: a missing scale or procedure stays visible in the report ([scale], [procedure])
  defaultValues: {
    procedure: "",
    yield: "",
    MW: "",
    eluent: "",
    state: "",
    scale: ""
  },
  customDefaults: [],
  textFormula: DEFAULT_TEXT_FORMULA
};

const STANDARD_FIELDS = [
  "Name",
  "num_in_article",
  "procedure",
  "yield",
  "MW",
  "scale",
  "mass",
  "calcmass",
  "eluent",
  "state",
  "solvent",
  "frequency",
  "HNMR",
  "CNMR",
  "FNMR",
  "DNMR",
  "PNMR",
  "SiNMR",
  "BNMR",
  "15NNMR",
  "HRMS",
  "Mass_Ionization"
];

class FormulaModal extends Modal {
  constructor(app, formula, selection, availableFields, onGenerate) {
    super(app);
    this.formula = formula;
    // not "selection": Obsidian's Modal has a property of that name
    this.reportSelection = selection;
    this.availableFields = availableFields;
    this.onGenerate = onGenerate;
  }

  onOpen() {
    try {
      this.render();
    } catch (error) {
      console.error("Chemistry Word Report", error);
      this.contentEl.createEl("p", { cls: "cwr-warning", text: `Could not show the report window: ${error?.message || error}` });
    }
  }

  render() {
    const { contentEl } = this;
    this.modalEl.addClass("cwr-report-modal");
    contentEl.createEl("h2", { text: "Generate chemistry Word report" });
    const sel = this.reportSelection;
    const count = `${sel.notes.length} note${sel.notes.length === 1 ? "" : "s"}`;
    contentEl.createEl("p", {
      cls: "cwr-serialized-path",
      text: sel.source === "dataview"
        ? `Dataview query in ${sel.note}: ${count}`
        : `Static table in ${sel.note}: ${count}`
    });
    if (sel.query) {
      const short = sel.query.replace(/\s+/g, " ").trim();
      contentEl.createEl("p", {
        cls: "setting-item-description cwr-query",
        text: `Query: ${short.length > 80 ? `${short.slice(0, 80)}…` : short}`
          + (sel.queryCount > 1 ? ` (the first of ${sel.queryCount} Dataview blocks in the note)` : "")
      });
    }
    const problems = [];
    if (sel.missing.length) problems.push(`Linked notes that do not exist (${sel.missing.length}): ${sel.missing.join(", ")}`);
    if (sel.skippedRows) problems.push(`Rows without a link to a note (skipped): ${sel.skippedRows}`);
    for (const text of problems) contentEl.createEl("p", { cls: "setting-item-description cwr-warning", text });

    contentEl.createEl("p", {
      cls: "setting-item-description cwr-formula-help",
      text: "Edit the formula if needed. Placeholders are replaced with values from each reaction note. Click a field below to insert it at the cursor. Formatting: **text** for bold and *text* for italics."
    });

    const textarea = contentEl.createEl("textarea", { cls: "cwr-formula-textarea" });
    textarea.value = this.formula;
    textarea.setAttr("spellcheck", "false");

    const fieldSection = contentEl.createDiv({ cls: "cwr-field-section" });
    fieldSection.createEl("div", { cls: "cwr-field-title", text: "Available fields" });
    const chips = fieldSection.createDiv({ cls: "cwr-field-chips" });
    for (const field of this.availableFields) {
      const placeholder = `[[${field}]]`;
      const chip = chips.createEl("button", {
        cls: "cwr-field-chip",
        text: placeholder,
        attr: { type: "button", title: `Insert ${placeholder}` }
      });
      chip.addEventListener("click", () => {
        const start = textarea.selectionStart ?? textarea.value.length;
        const end = textarea.selectionEnd ?? start;
        textarea.setRangeText(placeholder, start, end, "end");
        textarea.focus();
      });
    }

    fieldSection.createEl("p", {
      cls: "setting-item-description cwr-note-field-hint",
      text: "Any inline field from a reaction note can also be used. Note format example: **yield**:: 82%"
    });

    const buttons = contentEl.createDiv({ cls: "cwr-modal-buttons" });
    const cancel = buttons.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());

    const generate = buttons.createEl("button", { text: "Generate" });
    generate.addClass("mod-cta");
    generate.addEventListener("click", async () => {
      const formula = textarea.value.trim();
      if (!formula) {
        new Notice("Text formula cannot be empty.");
        return;
      }
      generate.disabled = true;
      cancel.disabled = true;
      try {
        await this.onGenerate(formula);
        this.close();
      } finally {
        generate.disabled = false;
        cancel.disabled = false;
      }
    });

    window.setTimeout(() => textarea.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ChemistryWordReportPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved, {
      defaultValues: Object.assign({}, DEFAULT_SETTINGS.defaultValues, saved.defaultValues || {}),
      customDefaults: Array.isArray(saved.customDefaults)
        ? saved.customDefaults.map(item => ({
          key: String(item?.key || ""),
          value: String(item?.value || "")
        }))
        : []
    });
    delete this.settings.pythonExecutable;
    delete this.settings.pythonPaths;

    this.addRibbonIcon("file-output", "Generate chemistry Word report", () => {
      void this.startReport();
    });

    this.addCommand({
      id: "generate-from-active-dataview-table",
      name: "Generate Word report from active Dataview table",
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        const available = Boolean(file && file.extension === "md");
        if (available && !checking) void this.startReport();
        return available;
      }
    });

    this.addSettingTab(new ChemistryWordReportSettingTab(this.app, this));
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  vaultBase() {
    const adapter = this.app.vault.adapter;
    return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : adapter.basePath;
  }

  combinedDefaultValues() {
    const combined = Object.assign({}, this.settings.defaultValues || {});
    for (const item of this.settings.customDefaults || []) {
      const key = String(item?.key || "").trim();
      if (key) combined[key] = String(item?.value ?? "");
    }
    return combined;
  }

  availableFields() {
    const custom = (this.settings.customDefaults || [])
      .map(item => String(item?.key || "").trim())
      .filter(Boolean);
    return [...new Set([...STANDARD_FIELDS, ...Object.keys(this.settings.defaultValues || {}), ...custom])];
  }

  resolveConfiguredPath(configuredPath) {
    const value = String(configuredPath || "").trim();
    if (!value) throw new Error("A required folder path is empty in the plugin settings.");
    const expanded = value.replace(/^~(?=[\\/]|$)/, os.homedir());
    if (path.win32.isAbsolute(expanded) || path.isAbsolute(expanded)) return path.normalize(expanded);
    return path.join(this.vaultBase(), ...normalizePath(expanded).split("/"));
  }

  errorMessage(error) {
    const stderr = String(error?.stderr || "").trim();
    return stderr || error?.message || String(error);
  }

  // The notes come from the Dataview query of the active note (Dataview API) or, if the note
  // has no query, from the links in the first column of a Markdown table in it.
  async startReport() {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      new Notice("Open a note with a Dataview query or a table of note links first.");
      return;
    }
    let selection;
    try {
      selection = await selectNotes(this.app, file);
    } catch (error) {
      console.error("Chemistry Word Report", error);
      new Notice(`Could not prepare the report: ${this.errorMessage(error)}`, 12000);
      return;
    }
    if (!selection.notes.length) {
      new Notice(`None of the linked notes exist: ${selection.missing.join(", ")}`, 12000);
      return;
    }
    new FormulaModal(
      this.app,
      this.settings.textFormula || DEFAULT_TEXT_FORMULA,
      selection,
      this.availableFields(),
      async formula => {
        this.settings.textFormula = formula;
        await this.saveSettings();
        await this.generateReport(selection, formula);
      }
    ).open();
  }

  async generateReport(selection, formula) {
    const notice = new Notice("Generating the Word report…", 0);
    try {
      const folderPath = this.resolveConfiguredPath(this.settings.folderPath);
      const imageFolder = this.resolveConfiguredPath(this.settings.imageFolder);
      const outputFolder = this.resolveConfiguredPath(this.settings.outputFolder);

      if (!fs.existsSync(folderPath)) throw new Error(`Reaction notes folder not found: ${folderPath}`);
      if (!fs.existsSync(imageFolder)) throw new Error(`Images folder not found: ${imageFolder}`);
      await fs.promises.mkdir(outputFolder, { recursive: true });

      const result = await generateChemistryReport({
        notes: selection.notes.map(note => ({ path: this.resolveConfiguredPath(note.path), target: note.target })),
        missingNotes: selection.missing,
        folderPath,
        outputFolder,
        imageFolder,
        vaultRoot: this.vaultBase(),
        defaults: this.combinedDefaultValues(),
        textFormula: formula,
        getImageSize: imagePath => {
          const image = nativeImage.createFromPath(imagePath);
          if (image.isEmpty()) return null;
          return image.getSize();
        }
      });
      notice.hide();

      const warnings = [];
      if (result.missing_notes?.length) warnings.push(`missing notes: ${result.missing_notes.join(", ")}`);
      if (result.missing_images?.length) warnings.push(`missing images: ${result.missing_images.join(", ")}`);
      if (result.skipped_without_num_in_article?.length) warnings.push(`skipped without num_in_article: ${result.skipped_without_num_in_article.join(", ")}`);
      const gapNames = { duplicate: "field written twice (not used; delete the extra line)", mass: "mass not recorded (no mass:: value)", calcmass: "calculated mass impossible (MW, scale or yield missing)", scale: "no scale", procedure: "no procedure", ionization: "no ionization" };
      for (const [key, notes] of Object.entries(result.missing_values || {})) warnings.push(`${gapNames[key] || key}: ${notes.join(", ")}`);
      if (result.calculated_mass?.length) warnings.push(`mass calculated from MW × scale × yield, not weighed ([[calcmass]]): ${result.calculated_mass.join(", ")}`);
      for (const [key, notes] of Object.entries(result.from_defaults || {})) warnings.push(`${key} from the default in the settings: ${notes.join(", ")}`);
      for (const n of result.nmr_headers || []) warnings.push(n);
      const suffix = warnings.length ? ` (${warnings.join("; ")})` : "";
      new Notice(`Report created from ${result.notes_reported} note(s)${suffix}.`, warnings.length ? 15000 : 6000);

      if (result.output_path) {
        const openError = await shell.openPath(result.output_path);
        if (openError) {
          shell.showItemInFolder(result.output_path);
          new Notice(`The report was created, but the operating system could not open it automatically: ${openError}`, 10000);
        }
      }
    } catch (error) {
      notice.hide();
      console.error("Chemistry Word Report", error);
      new Notice(`Report generation failed: ${this.errorMessage(error)}`, 15000);
      throw error;
    }
  }
}

class ChemistryWordReportSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "The report is generated locally inside Obsidian; Python and additional software are not required. Dataview must be enabled; Dataview Serializer is not needed. A report can also be made from a note with a hand-written table whose first column links to the reaction notes. Folder paths may be relative to the vault or absolute paths on the current operating system."
    });

    new Setting(containerEl).setName("Folders").setHeading();
    const pathSettings = [
      ["folder_path", "folderPath", "Journal", "Folder containing reaction notes."],
      ["output_folder", "outputFolder", "Report", "Folder where NMR_Report.docx files will be created."],
      ["image_folder", "imageFolder", "Files", "Folder containing the images referenced by the pic field."]
    ];
    for (const [name, key, placeholder, description] of pathSettings) {
      new Setting(containerEl)
        .setName(name)
        .setDesc(`${description} Vault-relative and absolute paths are supported.`)
        .addText(text => text
          .setPlaceholder(placeholder)
          .setValue(this.plugin.settings[key] || "")
          .onChange(async value => {
            this.plugin.settings[key] = value.trim();
            await this.plugin.saveSettings();
          }));
    }

    new Setting(containerEl).setName("Default placeholder values").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "These values are used only when the corresponding inline field is absent or empty in a reaction note; the report lists the notes that use one. Leave them empty to see gaps in the report: a missing scale or procedure is written as [scale] or [procedure], a missing ionization as [ionization], a missing mass:: as [mass not recorded]. Note format example: **yield**:: 82%"
    });
    const defaults = [
      ["procedure", "e.g. A"],
      ["yield", ""],
      ["MW", ""],
      ["eluent", ""],
      ["state", ""],
      ["scale", "e.g. 0.2"]
    ];
    for (const [key, placeholder] of defaults) {
      new Setting(containerEl)
        .setName(key)
        .addText(text => text
          .setPlaceholder(placeholder)
          .setValue(String(this.plugin.settings.defaultValues?.[key] ?? ""))
          .onChange(async value => {
            this.plugin.settings.defaultValues[key] = value;
            await this.plugin.saveSettings();
          }));
    }

    new Setting(containerEl).setName("Custom placeholder defaults").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "Add any additional field name and its default value. In a reaction note, write it as **field_name**:: value. In Text formula, insert it as [[field_name]]."
    });

    for (let index = 0; index < this.plugin.settings.customDefaults.length; index += 1) {
      const item = this.plugin.settings.customDefaults[index];
      new Setting(containerEl)
        .setClass("cwr-custom-placeholder")
        .setName(`Custom field ${index + 1}`)
        .addText(text => {
          text.inputEl.setAttr("aria-label", "Placeholder name");
          text.inputEl.setAttr("title", "Placeholder name");
          text.setPlaceholder("field_name")
            .setValue(item.key)
            .onChange(async value => {
              item.key = value.trim();
              await this.plugin.saveSettings();
            });
        })
        .addText(text => {
          text.inputEl.setAttr("aria-label", "Default value");
          text.inputEl.setAttr("title", "Default value");
          text.setPlaceholder("default value")
            .setValue(item.value)
            .onChange(async value => {
              item.value = value;
              await this.plugin.saveSettings();
            });
        })
        .addExtraButton(button => button
          .setIcon("trash-2")
          .setTooltip("Remove this custom field")
          .onClick(async () => {
            this.plugin.settings.customDefaults.splice(index, 1);
            await this.plugin.saveSettings();
            this.display();
          }));
    }

    new Setting(containerEl)
      .setName("Add a custom placeholder")
      .setDesc("Use the same field name in the reaction note and in Text formula for clarity.")
      .addButton(button => button
        .setButtonText("Add field")
        .onClick(async () => {
          this.plugin.settings.customDefaults.push({ key: "", value: "" });
          await this.plugin.saveSettings();
          this.display();
        }));

    new Setting(containerEl).setName("Text formula").setHeading();
    new Setting(containerEl)
      .setClass("cwr-formula-setting")
      .setName("Report text formula")
      .setDesc("Template used for each compound. Write placeholders as [[field_name]]. Use **text** for bold and *text* for italics. The formula is shown before each report, so it can be edited for an individual report.")
      .addTextArea(text => {
        text.inputEl.addClass("cwr-settings-formula");
        text.setValue(this.plugin.settings.textFormula || DEFAULT_TEXT_FORMULA)
          .onChange(async value => {
            this.plugin.settings.textFormula = value;
            await this.plugin.saveSettings();
          });
      });
  }
}

module.exports = ChemistryWordReportPlugin;
module.exports.FormulaModal = FormulaModal; // for tests; Obsidian ignores it
