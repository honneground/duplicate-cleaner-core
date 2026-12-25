import test from "node:test";
import assert from "node:assert/strict";

/** In-memory stand-ins for the File System Access API. */
class FakeFile {
  kind = "file";
  constructor(name, content, parent) {
    Object.assign(this, { name, content, parent });
  }
  async isSameEntry(other) {
    return this === other;
  }
  async getFile() {
    if (this.parent.children.get(this.name) !== this) throw new DOMException("gone", "NotFoundError");
    return new File([this.content], this.name, { lastModified: 1 });
  }
}

class FakeDir {
  kind = "directory";
  children = new Map();
  constructor(name, entries = {}) {
    this.name = name;
    for (const [key, value] of Object.entries(entries)) {
      this.children.set(key, value instanceof FakeDir ? value : new FakeFile(key, value, this));
    }
  }
  async isSameEntry(other) {
    return this === other;
  }
  async queryPermission() {
    return "granted";
  }
  async resolve(target) {
    if (this === target) return [];
    for (const [name, child] of this.children) {
      if (child === target) return [name];
      const below = child.kind === "directory" ? await child.resolve(target) : null;
      if (below) return [name, ...below];
    }
    return null;
  }
  async *values() {
    yield* this.children.values();
  }
  async getFileHandle(name) {
    const child = this.children.get(name);
    if (child?.kind !== "file") throw new DOMException("missing", "NotFoundError");
    return child;
  }
  async removeEntry(name) {
    if (!this.children.delete(name)) throw new DOMException("missing", "NotFoundError");
  }
}

globalThis.window = globalThis;
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "Chrome", platform: "Win32", maxTouchPoints: 0 },
  configurable: true,
});
let nextPick;
globalThis.showDirectoryPicker = async () => nextPick;
const engine = await import("../src/webEngine.ts");

async function add(dir) {
  nextPick = dir;
  return engine.pickWebFolder();
}

const scan = (...keys) =>
  engine.scanWebFolders(
    keys.map((path) => ({ path, protected: false })),
    {
      include_subfolders: true,
      include_hidden: true,
      extensions: ["jpg"],
      mode: "fast",
      supports_visual_thumbnails: false,
    },
    () => {},
    () => false
  );
const clean = (ids) =>
  engine.runWebCleanup(ids, { kind: "permanent" }, false, () => {}, () => false);

test("a folder inside an added folder is refused, in either order", async () => {
  const inner = new FakeDir("2024", { "only.jpg": "the only copy" });
  const outer = new FakeDir("Photos", { 2024: inner });
  const key = await add(outer);
  await assert.rejects(add(inner), /overlaps "Photos"/);
  assert.equal(await add(outer), null);
  assert.equal((await scan(key)).groups.length, 0);
  engine.removeWebRoot(key);

  const innerKey = await add(inner);
  await assert.rejects(add(outer), /overlaps "2024"/);
  engine.removeWebRoot(innerKey);
});

test("the same physical file is never its own duplicate", async () => {
  // Browsers may be unable to relate two handles (e.g. a symlinked folder).
  const inner = new FakeDir("2024", { "only.jpg": "the only copy" });
  const outer = new FakeDir("Photos", { 2024: inner });
  outer.resolve = inner.resolve = async () => null;
  const keys = [await add(outer), await add(inner)];
  assert.equal((await scan(...keys)).groups.length, 0);
  keys.forEach(engine.removeWebRoot);
});

test("deleted files in a recycle bin are not offered", async () => {
  const key = await add(
    new FakeDir("D", { "a.jpg": "x", $RECYCLE: new FakeDir("$RECYCLE"), "$RECYCLE.BIN": new FakeDir("$RECYCLE.BIN", { "b.jpg": "x" }) })
  );
  assert.equal((await scan(key)).groups.length, 0);
  engine.removeWebRoot(key);
});

test("cleanup reports what is gone and the rest can still be cleaned", async () => {
  const dir = new FakeDir("P", { "a.jpg": "one", "b.jpg": "one", "c.jpg": "two", "d.jpg": "two", "e.jpg": "two" });
  const key = await add(dir);
  const { groups } = await scan(key);
  assert.equal(groups.length, 2);
  const id = (name) => groups.flat().find((p) => p.name === name).id;

  const first = await clean([id("b.jpg"), id("d.jpg")]);
  assert.equal(first.count, 2);
  assert.deepEqual(new Set(first.removed), new Set([id("b.jpg"), id("d.jpg")]));
  assert.deepEqual([...dir.children.keys()], ["a.jpg", "c.jpg", "e.jpg"]);

  const second = await clean([id("e.jpg")]);
  assert.deepEqual(second.removed, [id("e.jpg")]);
  assert.deepEqual([...dir.children.keys()], ["a.jpg", "c.jpg"]);
  engine.removeWebRoot(key);
});

test("a file changed since the scan is kept", async () => {
  const dir = new FakeDir("P", { "a.jpg": "one", "b.jpg": "one" });
  const key = await add(dir);
  const { groups } = await scan(key);
  dir.children.get("b.jpg").content = "two";
  const report = await clean([groups[0].find((p) => p.name === "b.jpg").id]);
  assert.equal(report.count, 0);
  assert.equal(report.errors.length, 1);
  assert.equal(dir.children.size, 2);
  engine.removeWebRoot(key);
});
