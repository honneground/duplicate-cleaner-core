import type { ComponentType } from "react";

export type FormatGroup = {
  id: string;
  label: string;
  extensions: string[];
  description: string;
  /** Most browsers cannot decode this format, so web Standard mode skips it. */
  webStandardLimited?: boolean;
};

export type MinSizeOption = {
  label: string;
  value: number;
};

/**
 * A difference Standard mode ignores while its switch in Settings is off. The scan passes the
 * enabled ids to the app's analyzer, which then keeps files with that difference apart.
 */
export type MatchOption = {
  id: string;
  title: string;
  description: string;
  /** Also available in the browser version. */
  web: boolean;
  /** Enabled by default until the user turns it off. */
  defaultOn?: boolean;
  /** Invert the switch in Settings (for example, show an enabled-by-default rule as an off "Ignore ..." switch). */
  invert?: boolean;
};

export type AndroidStorageMode = "media_images" | "media_audio" | "saf";

export type CleanerAppConfig = {
  appName: string;
  appVersion: string;
  slug: string;
  repoSlug: string;
  storagePrefix: string;
  defaultSeedColor: string;
  defaultLightBgHex: string;
  defaultDarkBgHex: string;
  itemNounSingular: string;
  itemNounPlural: string;
  findingPhaseLabel: string;
  webMobileBannerMessage: string;
  webReadOnlyBannerMessage: string;
  androidPermissionBannerMessage: string;
  androidStorageMode: AndroidStorageMode;
  scanModes: "standard_and_fast" | "exact_file_only";
  exactFileDescriptionNative: string;
  exactFileDescriptionWeb: string;
  standardDescription?: string;
  standardDescriptionWeb?: string;
  standardAnalyzingLabel?: string;
  matchOptions?: MatchOption[];
  /**
   * What the app calls the descriptive fields of a file ("Tags"). Set it when the analyzer reports
   * `details`; it enables the "Most Complete Info" keep rule and makes it the default.
   */
  detailsLabel?: string;
  /** Reads those fields in the browser. Images are handled by the shared web engine. */
  webDetails?: (file: File) => Promise<string[] | undefined>;
  webStandardFingerprint?: (
    file: File,
    compare: ReadonlySet<string>
  ) => Promise<{ hashHex: string; width?: number; height?: number; frames?: number }>;
  webPickerStartIn?: "pictures" | "documents" | "downloads" | "music";
  androidMediaMoveHint?: string;
  androidMediaRootError?: string;
  formatFilterMode: "formats" | "categories_with_other";
  formatFilterTitle: string;
  formatHelpTitle: string;
  formatHelpNote: string;
  formatGroups: FormatGroup[];
  legacyDefaultFormatIds?: string[];
  newV3FormatIds?: string[];
  supportsMinSizeFilter: boolean;
  minSizeOptions?: MinSizeOption[];
  supportsVisualThumbnails: boolean;
  supportsAudioPreview?: boolean;
  compareLibraryDescription: string;
  compareTargetDescription: string;
  desktopInstallSubtitleWindows: string;
  desktopInstallSubtitleLinux: string;
  defaultOs?: string;
  defaultArch?: string;
  defaultInstallKind?: string;
  AppMark: ComponentType<{ className?: string }>;
  HeroArt: ComponentType<{ compare: boolean }>;
};

export const DEFAULT_MIN_SIZE_OPTIONS: MinSizeOption[] = [
  { label: "Any (> 0 B)", value: 0 },
  { label: "≥ 100 KB", value: 100 * 1024 },
  { label: "≥ 1 MB", value: 1024 * 1024 },
  { label: "≥ 10 MB", value: 10 * 1024 * 1024 },
  { label: "≥ 100 MB", value: 100 * 1024 * 1024 },
];
