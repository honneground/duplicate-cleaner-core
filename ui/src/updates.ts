export type UpdateCheckResult =
  | {
      status: "up_to_date";
      currentVersion: string;
      latestVersion: string;
      url: string;
    }
  | {
      status: "available";
      currentVersion: string;
      latestVersion: string;
      tag: string;
      url: string;
      notes: string;
      publishedAt: string | null;
    }
  | {
      status: "error";
      message: string;
      releasesUrl: string;
    };

export function repoUrlFor(repoSlug: string): string {
  return `https://github.com/${repoSlug}`;
}

export function releasesUrlFor(repoSlug: string): string {
  return `${repoUrlFor(repoSlug)}/releases`;
}

export function latestReleaseApiFor(repoSlug: string): string {
  return `https://api.github.com/repos/${repoSlug}/releases/latest`;
}

function parseVersion(raw: string): { core: number[]; pre: string[] } {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0];
  const [corePart, ...preParts] = cleaned.split("-");
  const core = corePart.split(".").map((seg) => {
    const num = Number.parseInt(seg, 10);
    return Number.isFinite(num) && num >= 0 ? num : 0;
  });
  const preRaw = preParts.join("-");
  const pre = preRaw ? preRaw.split(".").filter(Boolean) : [];
  return { core, pre };
}

/** Compare semver-like versions (`v0.3.10` > `0.3.4`, `0.3.5` > `0.3.5-rc.1`). */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const na = pa.core[i] ?? 0;
    const nb = pb.core[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const aNum = /^\d+$/.test(sa);
    const bNum = /^\d+$/.test(sb);
    if (aNum && bNum) return Number(sa) > Number(sb) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return sa.localeCompare(sb, "en");
  }
  return 0;
}

/** Release notes as plain text. The changelog link is left out: the dialog links to the release. */
export function plainReleaseNotes(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((line) => !/^\W*Full Changelog\b/i.test(line))
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^(\s*)[*-]\s+/, "$1• ")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*|`/g, "")
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type GitHubReleasePayload = {
  tag_name?: string;
  html_url?: string;
  body?: string | null;
  published_at?: string | null;
};

export type LatestReleaseResult =
  | {
      status: "ok";
      latestVersion: string;
      tag: string;
      url: string;
      notes: string;
      publishedAt: string | null;
    }
  | {
      status: "error";
      message: string;
      releasesUrl: string;
    };

export async function fetchLatestRelease(
  repoSlug: string,
  fetchImpl: typeof fetch = fetch
): Promise<LatestReleaseResult> {
  const repoUrl = repoUrlFor(repoSlug);
  const releasesUrl = releasesUrlFor(repoSlug);
  const apiUrl = latestReleaseApiFor(repoSlug);

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(apiUrl, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
      },
      cache: "no-store",
      signal: controller.signal,
    });

    if (response.status === 403 || response.status === 429) {
      return {
        status: "error",
        message: "GitHub rate limit reached. Try again later or open Releases.",
        releasesUrl,
      };
    }
    if (!response.ok) {
      return {
        status: "error",
        message: `Could not check GitHub (HTTP ${response.status}).`,
        releasesUrl,
      };
    }

    const data = (await response.json()) as GitHubReleasePayload;
    const rawTag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
    if (!rawTag) {
      return {
        status: "error",
        message: "Latest release response did not include a version tag.",
        releasesUrl,
      };
    }

    const latestVersion = rawTag.replace(/^v/i, "");
    const safeUrl =
      typeof data.html_url === "string" && data.html_url.startsWith(repoUrl)
        ? data.html_url
        : releasesUrl;

    return {
      status: "ok",
      latestVersion,
      tag: rawTag,
      url: safeUrl,
      notes: typeof data.body === "string" ? plainReleaseNotes(data.body) : "",
      publishedAt: typeof data.published_at === "string" ? data.published_at : null,
    };
  } catch (err) {
    const isAbort =
      (err instanceof DOMException && err.name === "AbortError") ||
      (err instanceof Error && err.name === "AbortError");
    return {
      status: "error",
      message: isAbort
        ? "Request timed out while contacting GitHub."
        : "Could not reach GitHub. Check your connection or open Releases.",
      releasesUrl,
    };
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function checkForUpdates(
  currentVersion: string,
  repoSlug: string,
  fetchImpl: typeof fetch = fetch
): Promise<UpdateCheckResult> {
  const latest = await fetchLatestRelease(repoSlug, fetchImpl);
  if (latest.status === "error") {
    return latest;
  }
  const normalizedCurrent = currentVersion.trim().replace(/^v/i, "");
  if (compareVersions(latest.latestVersion, normalizedCurrent) > 0) {
    return {
      status: "available",
      currentVersion: normalizedCurrent,
      latestVersion: latest.latestVersion,
      tag: latest.tag,
      url: latest.url,
      notes: latest.notes,
      publishedAt: latest.publishedAt,
    };
  }
  return {
    status: "up_to_date",
    currentVersion: normalizedCurrent,
    latestVersion: latest.latestVersion,
    url: latest.url,
  };
}

export function expectedAndroidAssetName(tag: string, arch?: string, slug = "duplicate-image-cleaner"): string | null {
  const cleanTag = tag.trim().startsWith("v") ? tag.trim() : `v${tag.trim()}`;
  if (arch === "arm64") {
    return `${slug}-${cleanTag}-android-arm64.apk`;
  }
  if (arch === "x64") {
    return `${slug}-${cleanTag}-android-x64.apk`;
  }
  return null;
}
