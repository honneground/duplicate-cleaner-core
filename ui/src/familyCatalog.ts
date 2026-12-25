import { compareVersions } from "./updates.ts";

export type FamilyAppEntry = {
  slug: string;
  name: string;
  shortDesc: string;
  repoSlug: string;
  webUrl: string;
  androidPackage: string;
};

export const FAMILY_APPS: readonly FamilyAppEntry[] = [
  {
    slug: "duplicate-image-cleaner",
    name: "Duplicate Image Cleaner",
    shortDesc: "Exact pixel matching across image formats",
    repoSlug: "honneground/duplicate-image-cleaner",
    webUrl: "https://honneground.github.io/duplicate-image-cleaner/",
    androidPackage: "local.duplicate_image_cleaner.desktop",
  },
  {
    slug: "duplicate-file-cleaner",
    name: "Duplicate File Cleaner",
    shortDesc: "Fast byte-exact deduplication for any file",
    repoSlug: "honneground/duplicate-file-cleaner",
    webUrl: "https://honneground.github.io/duplicate-file-cleaner/",
    androidPackage: "local.duplicate_file_cleaner.desktop",
  },
  {
    slug: "duplicate-document-cleaner",
    name: "Duplicate Document Cleaner",
    shortDesc: "Canonical matching for PDF, Office, ODF, EPUB, and text",
    repoSlug: "honneground/duplicate-document-cleaner",
    webUrl: "https://honneground.github.io/duplicate-document-cleaner/",
    androidPackage: "com.honneground.duplicatedocumentcleaner",
  },
  {
    slug: "duplicate-music-cleaner",
    name: "Duplicate Music Cleaner",
    shortDesc: "Decoded PCM matching with cover art and preview",
    repoSlug: "honneground/duplicate-music-cleaner",
    webUrl: "https://honneground.github.io/duplicate-music-cleaner/",
    androidPackage: "com.honneground.duplicatemusiccleaner",
  },
];

export function sisterAppsFor(currentSlug: string): FamilyAppEntry[] {
  return FAMILY_APPS.filter((app) => app.slug !== currentSlug);
}

export function isPendingApkNewer(pendingTag: string, currentVersion: string): boolean {
  return compareVersions(pendingTag, currentVersion) > 0;
}
