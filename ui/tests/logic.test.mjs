import test from "node:test";
import assert from "node:assert/strict";
import { dropRemoved, pick } from "../src/rules.ts";
import { pathsOverlap } from "../src/types.ts";
import { layoutRows, visibleRange } from "../src/virtualRows.ts";
import { addActivity, parseActivity, serializeActivity } from "../src/activityLog.ts";

test("same file name keeps the original location, then the older file", () => {
  const photo = (id, path, modified) => ({
    id, path, modified, name: path.split("/").pop(), rank: 0, size: 1, protected: false,
  });
  const nested = [photo(0, "Big/copies/IMG_1.jpg", 5), photo(1, "Photos/IMG_1.jpg", 9)];
  assert.deepEqual([...pick([nested], 0)], [0]);
  const sameDepth = [photo(0, "A/IMG_1.jpg", 9), photo(1, "B/IMG_1.jpg", 5)];
  assert.deepEqual([...pick([sameDepth], 0)], [0]);
});

test("cleanup keeps only groups that still need a decision", () => {
  const p = (id, isLibrary = false) => ({ id, protected: isLibrary });
  const ids = (groups) => groups.map((g) => g.map((x) => x.id));
  assert.deepEqual(ids(dropRemoved([[p(1), p(2)], [p(3), p(4), p(5)]], new Set([2, 5]))), [[3, 4]]);
  // Compare mode: library files alone are not duplicates to clean up.
  assert.deepEqual(ids(dropRemoved([[p(1, true), p(2, true), p(3)]], new Set([3]))), []);
});

test("nested folders overlap, similarly named siblings do not", () => {
  assert.ok(pathsOverlap("C:\\Photos", "c:/photos/2024", true));
  assert.ok(pathsOverlap("/home/a/", "/home/a", false));
  assert.ok(!pathsOverlap("/home/a", "/home/ab", false));
  assert.ok(!pathsOverlap("/home/A", "/home/a/b", false));
});

test("windowed list renders only rows near the viewport", () => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({ key: `r${i}`, kind: i % 3 ? "item" : "head" }));
  const measured = new Map([["r0", 60], ["r1", 100]]);
  const layout = layoutRows(rows, measured, { head: 50, item: 64 });
  // Unmeasured rows take the average of measured ones of the same kind.
  assert.equal(layout.offsets[3], 60 + 100 + 100);
  const total = layout.offsets[3000];
  assert.equal(total, 1000 * 60 + 2000 * 100);

  assert.deepEqual(visibleRange(layout, 0, 500, 0), { start: 0, end: 6 });
  const end = visibleRange(layout, total - 500, 500, 0);
  assert.equal(end.end, 3000);
  assert.ok(end.start > 2985);
  for (const top of [0, 260, 1234, total, total * 2]) {
    const { start, end } = visibleRange(layout, top, 800, 600);
    assert.ok(start < end && end - start < 40);
  }
  assert.deepEqual(visibleRange(layoutRows([], measured, {}), 0, 500, 0), { start: 0, end: 0 });
});

test("activity history survives storage and stays bounded", () => {
  let log = [];
  for (let i = 0; i < 40; i++) log = addActivity(log, { title: `t${i}`, items: ["a"] });
  assert.equal(log.length, 30);
  assert.equal(log[0].title, "t39");
  assert.deepEqual(parseActivity(serializeActivity(log)), log);

  const big = addActivity([], { title: "big", items: Array(2000).fill("x"), errors: ["e"] });
  const restored = parseActivity(serializeActivity(big))[0];
  assert.equal(restored.items.length, 1500);
  assert.equal(restored.omitted, 500);
  assert.deepEqual(parseActivity("{broken"), []);
  assert.deepEqual(parseActivity('[{"id":1}]'), []);
});

test("matching options default to off, survive storage, and drop unknown ids", async () => {
  const store = new Map();
  globalThis.window ??= globalThis;
  window.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
  const { availableMatchOptions, loadSettings, saveSettings } = await import("../src/settings.ts");
  const option = (id, web) => ({ id, title: id, description: "", web });
  const config = {
    storagePrefix: "t",
    scanModes: "standard_and_fast",
    formatGroups: [{ id: "a", extensions: ["a"] }],
    matchOptions: [option("tags", false), option("photo_info", true)],
  };
  const fresh = loadSettings(config);
  assert.deepEqual([fresh.compareOptions, fresh.includeHardlinks], [[], false]);

  saveSettings(config, { ...fresh, compareOptions: ["gone", "photo_info"], includeHardlinks: true });
  const saved = loadSettings(config);
  assert.deepEqual([saved.compareOptions, saved.includeHardlinks], [["photo_info"], true]);

  // An option that is on by default stays off once the user has turned it off.
  const speed = { ...config, storagePrefix: "s", matchOptions: [{ ...option("speed", true), defaultOn: true }] };
  assert.deepEqual(loadSettings(speed).compareOptions, ["speed"]);
  store.set("s.settings.v2", JSON.stringify({ schemaVersion: 3, scanMode: "standard" }));
  assert.deepEqual(loadSettings(speed).compareOptions, ["speed"], "saved before the option existed");
  saveSettings(speed, { ...loadSettings(speed), compareOptions: [] });
  assert.deepEqual(loadSettings(speed).compareOptions, []);

  const ids = (settings, isWeb) => availableMatchOptions(config, settings, isWeb).map((o) => o.id);
  assert.deepEqual(ids({ scanMode: "standard" }, false), ["tags", "photo_info"]);
  assert.deepEqual(ids({ scanMode: "standard" }, true), ["photo_info"]);
  assert.deepEqual(ids({ scanMode: "fast" }, false), [], "Fast mode compares every byte anyway");
});

test("the copy with the most complete information is kept, ties fall through", async () => {
  const rules = await import("../src/rules.ts");
  const file = (id, name, details) => ({
    id, name, details, path: `Music/${name}`, rank: 0, size: 1, modified: 1, protected: false,
  });
  const rule = rules.DEFAULT_KEEP_RULE_WITH_INFO;
  const removed = (...group) => [...rules.pick([group], rule)];
  assert.deepEqual(removed(file(0, "a", ["Title"]), file(1, "b", ["Title", "Album"])), [0]);
  assert.deepEqual(removed(file(0, "b", ["Title"]), file(1, "a", ["Album"])), [0]);
  assert.deepEqual(removed(file(0, "b"), file(1, "a")), [0], "Fast mode has no details");

  const ids = (supported) => rules.availableCriteria(supported).map((c) => c.id);
  assert.equal(ids(true).includes("info_most"), true);
  assert.equal(ids(false).includes("info_most"), false);
  assert.equal(rules.nextTieBreakerCriterion(["name_asc"], true), "info_most");
  assert.equal(rules.nextTieBreakerCriterion(["name_asc"]), "size_asc");

  const { createDefaultSettings } = await import("../src/settings.ts");
  const config = { formatGroups: [] };
  const criteria = (c) => createDefaultSettings(c).defaultKeepRule.criteria;
  assert.deepEqual(criteria({ ...config, detailsLabel: "Tags" }), ["info_most", "name_asc"]);
  assert.deepEqual(criteria(config), ["name_asc"]);
});

test("release notes are shown as plain text", async () => {
  const { plainReleaseNotes } = await import("../src/updates.ts");
  const link = "**Full Changelog**: https://github.com/o/r/compare/v1.0.2...v1.1.0";
  assert.equal(plainReleaseNotes(link), "");
  assert.equal(
    plainReleaseNotes(`## What's new\r\n* Adds **dark** mode by [Ann](https://x.y)\r\n- Fixes \`scan\`\r\n\r\n\r\n${link}`),
    "What's new\n• Adds dark mode by Ann\n• Fixes scan"
  );
});

test("sisterAppsFor excludes current app and isPendingApkNewer compares versions", async () => {
  const { FAMILY_APPS, sisterAppsFor, isPendingApkNewer } = await import(
    "../src/familyCatalog.ts"
  );
  assert.equal(FAMILY_APPS.length, 4);
  const sisters = sisterAppsFor("duplicate-image-cleaner");
  assert.equal(sisters.length, 3);
  assert.equal(sisters.some((a) => a.slug === "duplicate-image-cleaner"), false);
  assert.equal(isPendingApkNewer("v1.2.0", "1.1.1"), true);
  assert.equal(isPendingApkNewer("v1.1.1", "1.1.1"), false);
  assert.equal(isPendingApkNewer("v1.1.0", "1.1.1"), false);
});

test("fetchLatestRelease sanitizes untrusted URLs and handles errors", async () => {
  const { fetchLatestRelease } = await import("../src/updates.ts");
  const ok = await fetchLatestRelease("honneground/duplicate-file-cleaner", async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: "v1.2.0",
      html_url: "https://evil.example/payload",
      body: "## Notes\n- Added sister apps",
      published_at: "2026-12-25T10:00:00Z",
    }),
  }));
  assert.equal(ok.status, "ok");
  assert.equal(ok.tag, "v1.2.0");
  assert.equal(ok.latestVersion, "1.2.0");
  assert.equal(ok.url, "https://github.com/honneground/duplicate-file-cleaner/releases");
  assert.equal(ok.notes, "Notes\n• Added sister apps");

  const limited = await fetchLatestRelease("honneground/duplicate-file-cleaner", async () => ({
    ok: false,
    status: 403,
    json: async () => ({}),
  }));
  assert.equal(limited.status, "error");
});

test("inverted match options display as off by default while keeping id active", async () => {
  const { createDefaultSettings, isMatchOptionChecked, toggleMatchOption } = await import(
    "../src/settings.ts"
  );
  const opt = {
    id: "animation_timing",
    title: "Ignore animation speed",
    description: "Match identical frames regardless of delay.",
    web: true,
    defaultOn: true,
    invert: true,
  };
  const defaults = createDefaultSettings({
    formatGroups: [],
    matchOptions: [opt],
  });
  assert.deepEqual(defaults.compareOptions, ["animation_timing"]);
  assert.equal(isMatchOptionChecked(opt, defaults.compareOptions), false);

  const ignored = toggleMatchOption(opt, defaults.compareOptions, true);
  assert.deepEqual(ignored, []);
  assert.equal(isMatchOptionChecked(opt, ignored), true);

  const restored = toggleMatchOption(opt, ignored, false);
  assert.deepEqual(restored, ["animation_timing"]);
  assert.equal(isMatchOptionChecked(opt, restored), false);
});
