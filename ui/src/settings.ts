import type { CleanerAppConfig, MatchOption } from "./appConfig.ts";
import {
  DEFAULT_KEEP_RULE,
  DEFAULT_KEEP_RULE_WITH_INFO,
  normalizeKeepRule,
  type KeepRuleConfig,
} from "./rules.ts";
import type { ThemeMode } from "./theme.ts";

export type CleanupMode = "trash" | "permanent" | "folder";
export type ScanMode = "standard" | "fast";

export type AppSettings = {
  schemaVersion?: number;
  themeMode: ThemeMode;
  seedColor: string;
  defaultKeepRule: KeepRuleConfig;
  defaultCleanupMode: CleanupMode;
  defaultDestination: string | null;
  androidUseSafMove: boolean;
  androidSafTreeUri: string | null;
  androidSafTreeLabel: string | null;
  defaultPruneEmpty: boolean;
  scanMode: ScanMode;
  includeSubfolders: boolean;
  includeHidden: boolean;
  /** Selected format/category group IDs (defaults to all groups enabled). */
  enabledFormats: string[];
  minFileSize: number;
  /** Ids of the enabled `matchOptions`: differences that keep files apart in Standard mode. */
  compareOptions: string[];
  includeHardlinks: boolean;
};

const SCHEMA_VERSION = 3;

export function createDefaultSettings(config: CleanerAppConfig): AppSettings {
  const keepRule = config.detailsLabel ? DEFAULT_KEEP_RULE_WITH_INFO : DEFAULT_KEEP_RULE;
  return {
    schemaVersion: SCHEMA_VERSION,
    themeMode: "system",
    seedColor: config.defaultSeedColor,
    defaultKeepRule: { manual: false, criteria: [...keepRule.criteria] },
    defaultCleanupMode: "trash",
    defaultDestination: null,
    androidUseSafMove: false,
    androidSafTreeUri: null,
    androidSafTreeLabel: null,
    defaultPruneEmpty: false,
    scanMode: "standard",
    includeSubfolders: true,
    includeHidden: false,
    enabledFormats: config.formatGroups.map((g) => g.id),
    minFileSize: 0,
    compareOptions: (config.matchOptions ?? [])
      .filter((option) => option.defaultOn)
      .map((option) => option.id),
    includeHardlinks: false,
  };
}

function storageKeysFor(config: CleanerAppConfig): { current: string; legacy: string } {
  return {
    current: `${config.storagePrefix}.settings.v2`,
    legacy: `${config.storagePrefix}.settings.v1`,
  };
}

export function loadSettings(config: CleanerAppConfig): AppSettings {
  const defaults = createDefaultSettings(config);
  const { current, legacy } = storageKeysFor(config);
  try {
    const raw = window.localStorage.getItem(current);
    const legacyRaw = !raw ? window.localStorage.getItem(legacy) : null;
    const source = raw ?? legacyRaw;
    if (!source) return defaults;

    const parsed = JSON.parse(source) as Partial<AppSettings> & { defaultRule?: number };
    const storedVersion = typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 2;
    const validIds = new Set(config.formatGroups.map((g) => g.id));

    let enabled: string[] = Array.isArray(parsed.enabledFormats)
      ? parsed.enabledFormats.filter((id) => validIds.has(id))
      : defaults.enabledFormats;

    const needsV3Migration = storedVersion < SCHEMA_VERSION;
    if (
      needsV3Migration &&
      config.formatFilterMode === "formats" &&
      config.legacyDefaultFormatIds?.length &&
      config.newV3FormatIds?.length &&
      Array.isArray(parsed.enabledFormats)
    ) {
      const hasAllPrevDefaults = config.legacyDefaultFormatIds.every((id) => enabled.includes(id));
      if (hasAllPrevDefaults) {
        const merged = new Set([...enabled, ...config.newV3FormatIds]);
        enabled = config.formatGroups.map((g) => g.id).filter((id) => merged.has(id));
      }
    }

    if (enabled.length === 0) {
      enabled = defaults.enabledFormats;
    }

    const seedColor =
      typeof parsed.seedColor === "string" && /^#[0-9a-f]{6}$/i.test(parsed.seedColor)
        ? legacyRaw && parsed.seedColor.toLowerCase() === "#50607a"
          ? defaults.seedColor
          : parsed.seedColor
        : defaults.seedColor;

    const defaultDestination =
      typeof parsed.defaultDestination === "string" && parsed.defaultDestination.trim()
        ? parsed.defaultDestination
        : null;

    const defaultCleanupMode: CleanupMode =
      parsed.defaultCleanupMode === "trash" ||
      parsed.defaultCleanupMode === "permanent" ||
      parsed.defaultCleanupMode === "folder"
        ? parsed.defaultCleanupMode
        : defaultDestination
          ? "folder"
          : "trash";

    const compareOptions = Array.isArray(parsed.compareOptions)
      ? parsed.compareOptions
      : defaults.compareOptions;

    const result: AppSettings = {
      schemaVersion: SCHEMA_VERSION,
      themeMode:
        parsed.themeMode === "light" || parsed.themeMode === "dark" || parsed.themeMode === "system"
          ? parsed.themeMode
          : defaults.themeMode,
      seedColor,
      defaultKeepRule: normalizeKeepRule(
        parsed.defaultKeepRule ?? parsed.defaultRule ?? defaults.defaultKeepRule
      ),
      defaultCleanupMode,
      defaultDestination,
      androidUseSafMove: Boolean(parsed.androidUseSafMove),
      androidSafTreeUri:
        typeof parsed.androidSafTreeUri === "string" && parsed.androidSafTreeUri.trim()
          ? parsed.androidSafTreeUri
          : null,
      androidSafTreeLabel:
        typeof parsed.androidSafTreeLabel === "string" && parsed.androidSafTreeLabel.trim()
          ? parsed.androidSafTreeLabel
          : null,
      defaultPruneEmpty: Boolean(parsed.defaultPruneEmpty),
      scanMode:
        config.scanModes === "exact_file_only"
          ? "standard"
          : parsed.scanMode === "fast"
            ? "fast"
            : "standard",
      includeSubfolders:
        typeof parsed.includeSubfolders === "boolean"
          ? parsed.includeSubfolders
          : defaults.includeSubfolders,
      includeHidden: Boolean(parsed.includeHidden),
      enabledFormats: enabled,
      minFileSize:
        typeof parsed.minFileSize === "number" && Number.isFinite(parsed.minFileSize) && parsed.minFileSize >= 0
          ? Math.floor(parsed.minFileSize)
          : 0,
      compareOptions: (config.matchOptions ?? [])
        .map((option) => option.id)
        .filter((id) => compareOptions.includes(id)),
      includeHardlinks: parsed.includeHardlinks === true,
    };

    if (legacyRaw || needsV3Migration) {
      saveSettings(config, result);
    }
    return result;
  } catch {
    return defaults;
  }
}

export function saveSettings(config: CleanerAppConfig, settings: AppSettings): void {
  const { current } = storageKeysFor(config);
  try {
    window.localStorage.setItem(
      current,
      JSON.stringify({ ...settings, schemaVersion: SCHEMA_VERSION })
    );
  } catch {
    // Ignore storage quota or private mode failures.
  }
}

/** Matching options that apply here; Fast mode always compares every byte. */
export function availableMatchOptions(
  config: CleanerAppConfig,
  settings: Pick<AppSettings, "scanMode">,
  isWeb: boolean
): MatchOption[] {
  if (config.scanModes === "exact_file_only" || settings.scanMode === "fast") return [];
  return (config.matchOptions ?? []).filter((option) => option.web || !isWeb);
}

export function isMatchOptionChecked(
  option: Pick<MatchOption, "id" | "invert">,
  compareOptions: readonly string[]
): boolean {
  const active = compareOptions.includes(option.id);
  return option.invert ? !active : active;
}

export function toggleMatchOption(
  option: Pick<MatchOption, "id" | "invert">,
  compareOptions: readonly string[],
  checked: boolean
): string[] {
  const shouldEnable = option.invert ? !checked : checked;
  if (shouldEnable) {
    return compareOptions.includes(option.id) ? [...compareOptions] : [...compareOptions, option.id];
  }
  return compareOptions.filter((id) => id !== option.id);
}

export function expandEnabledExtensions(config: CleanerAppConfig, enabledIds: string[]): string[] {
  const out: string[] = [];
  for (const group of config.formatGroups) {
    if (enabledIds.includes(group.id)) {
      out.push(...group.extensions);
    }
  }
  return out;
}

export function resolveExtensionFilters(
  config: CleanerAppConfig,
  enabledIds: string[]
): { extensions: string[]; excluded_extensions: string[] } {
  if (config.formatFilterMode !== "categories_with_other") {
    return {
      extensions: expandEnabledExtensions(config, enabledIds),
      excluded_extensions: [],
    };
  }
  const active = new Set(enabledIds);
  const allGroups = config.formatGroups;
  const allSelected = allGroups.every((g) => active.has(g.id));
  if (allSelected) {
    return { extensions: [], excluded_extensions: [] };
  }
  if (active.has("other")) {
    const excluded: string[] = [];
    for (const group of allGroups) {
      if (group.id !== "other" && !active.has(group.id)) {
        excluded.push(...group.extensions);
      }
    }
    return { extensions: [], excluded_extensions: excluded };
  }
  const included: string[] = [];
  for (const group of allGroups) {
    if (group.id !== "other" && active.has(group.id)) {
      included.push(...group.extensions);
    }
  }
  return { extensions: included, excluded_extensions: [] };
}
