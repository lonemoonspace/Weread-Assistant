const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { contentSecurityPolicy } = require("../security");

const PUBLIC_DIR = path.join(__dirname, "..", "..", "public");
const ASSETS_DIR = path.join(PUBLIC_DIR, "assets");

// 全部静态文件（相对路径与内容）的摘要，任何一个文件变化都会改变
function assetsHash(dir = ASSETS_DIR) {
  const files = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const content = fs.readFileSync(path.join(dir, file));
    hash.update(`${file}\0${content.length}\0`).update(content);
  }
  return hash.digest("hex").slice(0, 12);
}

// 读取页面，把其中的静态文件地址换成带摘要的目录。只认 src="assets/…" 与 href="assets/…" 这种双引号写法，
// 页面中不要用别的写法引用静态文件（panel-smoke 会检查没有漏换的地址）
function loadPage(name, versionedPrefix) {
  return fs.readFileSync(path.join(PUBLIC_DIR, name), "utf8").replace(/(\s(?:src|href)=")assets\//g, `$1${versionedPrefix}/`);
}

// 健康检查、静态资源与两个页面（主页面、登录页）。
// 页面引用 assets/v-<摘要>/ 下的静态文件，模块之间是相对路径，所以整套文件都在这个目录下：升级后地址随内容变化，
// 不会用到浏览器或反向代理缓存的旧文件（Cloudflare 默认把浏览器缓存时间延长到 4 小时，靠响应头不能避免）。
// 摘要与页面在启动时算好，修改静态文件后要重启面板
function pageRoutes() {
  const router = express.Router();
  const versionedPrefix = `assets/v-${assetsHash()}`;
  const indexPage = loadPage("index.html", versionedPrefix);
  const loginPage = loadPage("login.html", versionedPrefix);

  router.get("/healthz", (req, res) => {
    res.json({ status: "ok" });
  });

  // 内容不变地址就不变，可以一直缓存；其他版本的摘要落到下面的 /assets，返回 404
  router.use(`/${versionedPrefix}`, express.static(ASSETS_DIR, { index: false, fallthrough: false, immutable: true, maxAge: "365d" }));
  router.use("/assets", express.static(ASSETS_DIR, { index: false, fallthrough: false }));

  router.get("/", (req, res) => {
    if (!req.sessionToken) {
      res.redirect(302, "login");
      return;
    }
    res.set("Content-Security-Policy", contentSecurityPolicy({ allowEval: true }));
    // 页面是否可见取决于会话，不让浏览器或代理缓存
    res.set("Cache-Control", "no-store");
    res.type("html").send(indexPage);
  });

  router.get("/login", (req, res) => {
    if (req.sessionToken) {
      res.redirect(302, "./");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.type("html").send(loginPage);
  });

  return router;
}

module.exports = { assetsHash, pageRoutes };
