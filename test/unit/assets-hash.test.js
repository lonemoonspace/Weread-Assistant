const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { assetsHash } = require("../../src/panel/http/routes/pages");

describe("静态文件的内容摘要", () => {
  it("内容、文件名或文件数变化时改变，只改修改时间时不变", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assets-hash-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const nested = path.join(dir, "app", "main.js");
    fs.mkdirSync(path.dirname(nested));
    fs.writeFileSync(nested, "one");
    const first = assetsHash(dir);
    assert.match(first, /^[0-9a-f]{12}$/);

    fs.utimesSync(nested, new Date(0), new Date(0));
    assert.equal(assetsHash(dir), first);

    fs.writeFileSync(nested, "two");
    const changed = assetsHash(dir);
    assert.notEqual(changed, first);

    fs.renameSync(nested, path.join(dir, "app", "other.js"));
    const renamed = assetsHash(dir);
    assert.notEqual(renamed, changed);

    fs.writeFileSync(path.join(dir, "new.css"), "");
    assert.notEqual(assetsHash(dir), renamed);
  });
});
