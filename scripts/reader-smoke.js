#!/usr/bin/env node
/**
 * 自动阅读流程 smoke 测试。
 *
 * 用本地模拟页面（scripts/fixtures/mock-weread.js）驱动真实浏览器跑完整的 runOnce，
 * 覆盖扫码登录、二维码过期刷新、等待超时、cookies 损坏、选书、翻章、读完回到目录、白屏刷新等分支，
 * 并检查阅读循环的翻动节奏是否符合配置；再以面板的方式启动阅读子进程（src/reader/worker.js），
 * 检查经 IPC 上报的事件，以及收到 SIGTERM 后关闭浏览器。不访问微信读书。
 *
 * 用法: SELENIUM_URL=http://localhost:4444 node scripts/reader-smoke.js
 *   READER_SMOKE_ONLY=<场景名> 只运行一个场景（login / push-hang / timeout / no-entry / no-qr / qr-late / corrupt / reading / single /
 *   single-only / no-catalog / shot-fail / profile（仅内置浏览器） / worker / worker-stop / worker-no-selenium）。
 *   SELENIUM_URL 默认 http://localhost:4444，也可以直接指向 chromedriver（如 http://localhost:9515）；
 *   设为空（SELENIUM_URL= node scripts/reader-smoke.js）时使用内置浏览器，即本机的 chromedriver 与 Chromium。
 *   浏览器需要能访问本机的模拟服务；Selenium 跑在容器里时用 --network host 启动，
 *   或通过 MOCK_HOST 指定浏览器访问本机时使用的地址。
 */

const assert = require("assert");
const { fork } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { PNG } = require("pngjs");

const { resolveConfig } = require(path.resolve(__dirname, "..", "src", "config", "resolve"));
const { runOnce } = require(path.resolve(__dirname, "..", "src", "reader", "run"));
const { startMockWeread } = require("./fixtures/mock-weread");

const WORKER_PATH = path.resolve(__dirname, "..", "src", "reader", "worker.js");
const SELENIUM_URL = process.env.SELENIUM_URL ?? "http://localhost:4444";
const BUILTIN = SELENIUM_URL === "";
const ONLY = process.env.READER_SMOKE_ONLY || "";

// 所有场景共用的缩短版时间参数
const FAST_TIMING = {
  loginPollMs: 300,
  elementWaitMs: 2000,
  pageWaitMs: 5000,
  optionalWaitMs: 2000,
};

function startNtfyMock() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// 接受连接但从不响应的推送服务，记录收到请求的时间
function startHangingServer() {
  const received = [];
  const sockets = new Set();
  const server = http.createServer((req) => {
    received.push(Date.now());
    req.resume();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        received,
        close: () => {
          sockets.forEach((socket) => socket.destroy());
          return new Promise((done) => server.close(done));
        },
      });
    });
  });
}

async function withCapturedConsole(fn) {
  const original = { info: console.info, warn: console.warn, error: console.error, debug: console.debug, log: console.log };
  const logs = [];
  const capture = (...args) => logs.push(args.map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(" "));
  Object.assign(console, { info: capture, warn: capture, error: capture, debug: capture, log: capture });
  try {
    return await fn();
  } catch (error) {
    error.capturedLogs = logs;
    throw error;
  } finally {
    Object.assign(console, original);
  }
}

function countEvents(events, type) {
  return events.filter((event) => event.type === type).length;
}

async function until(check, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// 与面板相同的方式启动阅读子进程：经 IPC 下发配置，收集上报的事件与标准输出
function startWorker(message) {
  const child = fork(WORKER_PATH, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const reported = [];
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.on("message", (event) => reported.push(event));
  const exited = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  child.send({ type: "start", ...message });
  return { child, reported, exited, output: () => output };
}

// 内置浏览器的 chromedriver 与 Chromium 进程（无界面模式）。只看本次 smoke 开始之后出现的进程，
// 机器上原有的浏览器不算在内；同时运行的其他程序新启动的同类进程仍会被算进来
let preexistingProcesses = new Set();

function builtinProcesses() {
  return fs
    .readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid) && !preexistingProcesses.has(pid))
    .filter((pid) => {
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        return /chromedriver/.test(cmdline) || cmdline.includes("--headless=new");
      } catch (_) {
        return false;
      }
    });
}

// 会话被删除后，WebDriver 对该会话的请求返回 invalid session id；内置浏览器时 chromedriver 与浏览器进程都已退出
async function sessionClosed(sessionId) {
  if (BUILTIN) {
    for (let i = 0; i < 50 && builtinProcesses().length > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return builtinProcesses().length === 0;
  }
  const res = await fetch(`${SELENIUM_URL.replace(/\/+$/, "")}/session/${sessionId}/url`);
  const body = await res.json().catch(() => ({}));
  return res.status === 404 && body.value && body.value.error === "invalid session id";
}

async function main() {
  if (BUILTIN) {
    preexistingProcesses = new Set(builtinProcesses());
  }
  const mock = await startMockWeread();
  const ntfy = await startNtfyMock();
  const results = [];

  // 建立临时数据目录，运行一次 runOnce，再交给 check 断言；values 可以是接收首页地址的函数
  const scenario = async (title, { name, site, values = {}, mode, timing, prepare, check, screenshotDir }) => {
    if (ONLY && ONLY !== name) {
      return;
    }
    const homeUrl = mock.addScenario(name, site);
    const extraValues = typeof values === "function" ? values(homeUrl) : values;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `reader-smoke-${name}-`));
    ntfy.requests.length = 0;
    const config = resolveConfig({
      seleniumUrl: SELENIUM_URL,
      dataDir,
      ntfyTopic: "reader_smoke",
      ntfyServer: ntfy.baseUrl,
      screenshot: false,
      // 书架中找不到书时打开的默认阅读链接也指向模拟页面，任何场景都不访问微信读书
      bookUrl: `${homeUrl}reader?book=1&ch=1`,
      ...extraValues,
    });
    if (prepare) {
      prepare(dataDir);
    }

    const startedAt = Date.now();
    // 上报的事件，附带上报时间与当时数据目录中的文件（运行结束后会删除的登录截图只能在这时看到）
    const reports = [];
    const report = (event, data = {}) => reports.push({ event, data, at: Date.now(), files: fs.readdirSync(dataDir) });
    const note = await withCapturedConsole(async () => {
      const result = await runOnce(config, {
        mode,
        homeUrl,
        report,
        timing: { ...FAST_TIMING, ...timing },
        screenshotDir: screenshotDir ? screenshotDir(dataDir) : undefined,
      });
      return check({ result, events: mock.events(name), pushes: ntfy.requests, dataDir, reports, startedAt });
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    results.push(title);
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    console.log(`✅ ${title}（${seconds} 秒${note ? `，${note}` : ""}）`);
  };

  try {
    await scenario("扫码登录：二维码过期后刷新，扫码成功后保存 cookies", {
      name: "login",
      site: { qrExpireMs: 3000, scanOnQr: 2, scanDelayMs: 1500 },
      mode: "login",
      timing: { loginTimeoutMs: 30000, loginLinkPushIntervalMs: 10 * 60000 },
      check({ result, events, pushes, dataDir }) {
        assert.strictEqual(result.status, "success");
        assert.ok(countEvents(events, "refresh") >= 1, "二维码过期后应点击刷新");
        // 从二维码图片解出的登录链接被推送；刷新后的链接因推送间隔限制不再推送
        const loginPushes = pushes.filter((push) => push.title.endsWith("需要扫码"));
        assert.strictEqual(loginPushes.length, 1);
        assert.strictEqual(loginPushes[0].click, mock.loginUrlFor("login", 1));
        const cookies = JSON.parse(fs.readFileSync(path.join(dataDir, "cookies.json"), "utf8"));
        assert.ok(cookies.some((cookie) => cookie.name === "wr_vid"));
        // cookies 与二维码等同于登录状态，只允许属主访问
        assert.strictEqual(fs.statSync(dataDir).mode & 0o777, 0o700);
        assert.strictEqual(fs.statSync(path.join(dataDir, "cookies.json")).mode & 0o777, 0o600);
        // 浏览器界面语言与 Accept-Language 为中文
        const lang = events.find((event) => event.type === "lang");
        assert.strictEqual(lang && lang.lang, "zh-CN");
        assert.match(events.find((event) => event.type === "home").acceptLanguage, /^zh-CN/);
        // 登录完成后删除登录弹窗的截图（整页截图可能含昵称、头像）
        for (const name of ["login.png", "login-qr.png"]) {
          assert.ok(!fs.existsSync(path.join(dataDir, name)), `登录后应删除 ${name}`);
        }
      },
    });

    const hanging = await startHangingServer();
    await scenario("推送服务没有响应：先上报二维码，推送在后台发送，不拖慢登录；运行结束时最多再等 10 秒", {
      name: "push-hang",
      // 扫码延迟要长于找到并截取二维码的时间，否则页面在截图前就已登录
      site: { qrExpireMs: 60000, scanOnQr: 1, scanDelayMs: 6000 },
      mode: "login",
      values: { ntfyServer: hanging.baseUrl },
      timing: { loginTimeoutMs: 30000 },
      check({ result, reports, startedAt }) {
        assert.strictEqual(result.status, "success");
        const shown = reports.find((item) => item.event === "login-required");
        const loggedIn = reports.find((item) => item.event === "login-ok");
        assert.ok(shown && loggedIn, "应上报 login-required 与 login-ok");
        assert.ok(hanging.received.length >= 1, "应向推送服务发出请求");
        // 修复前要等推送超时（15 秒）后才上报二维码
        assert.ok(shown.at <= hanging.received[0] + 1000, "login-required 应在推送之前上报");
        assert.ok(loggedIn.at - shown.at < 10000, `从显示二维码到登录完成用了 ${loggedIn.at - shown.at} 毫秒`);
        const seconds = (Date.now() - startedAt) / 1000;
        assert.ok(seconds < 40, `运行用了 ${seconds} 秒，结束时等待推送不应超过 10 秒`);
      },
    });
    await hanging.close();

    await scenario("等待扫码超时：不限次数刷新二维码，以 login-timeout 结束并通知", {
      name: "timeout",
      site: { qrExpireMs: 1500 },
      mode: "login",
      timing: { loginTimeoutMs: 25000 },
      check({ result, events, pushes, dataDir }) {
        assert.strictEqual(result.status, "login-timeout");
        // 旧版最多等 3 轮；现在等待时长内二维码过期就刷新
        assert.ok(countEvents(events, "refresh") >= 3, `刷新次数 ${countEvents(events, "refresh")} 应不少于 3`);
        assert.ok(pushes.some((push) => push.title.endsWith("运行失败") && push.message.includes("等待扫码超时")));
        // 扫码超时后也删除登录截图
        const left = fs.readdirSync(dataDir).filter((file) => /^login.*\.png$/.test(file));
        assert.deepStrictEqual(left, [], `扫码超时后不应留下登录截图：${left.join(",")}`);
        return `刷新二维码 ${countEvents(events, "refresh")} 次`;
      },
    });

    await scenario("首页没有登录入口与书架：刷新重试一次后失败，不等到扫码超时", {
      name: "no-entry",
      site: { noEntry: true },
      mode: "login",
      timing: { loginTimeoutMs: 120000, pageWaitMs: 1500 },
      check({ result }) {
        assert.strictEqual(result.status, "error");
        assert.match(result.error, /首页未出现“登录”入口或“我的书架”/);
      },
    });

    await scenario("点击登录后没有二维码：刷新重试一次后失败，不等到扫码超时", {
      name: "no-qr",
      site: { noQr: true },
      mode: "login",
      timing: { loginTimeoutMs: 120000 },
      check({ result, events }) {
        assert.strictEqual(result.status, "error");
        assert.match(result.error, /未能打开扫码登录弹窗/);
        assert.strictEqual(countEvents(events, "login-click"), 2, "应刷新页面后再点击一次登录");
      },
    });

    await scenario("弹窗打开后二维码图片迟迟不出现：保存整页截图，删除之前的二维码截图，不把书籍封面当作二维码", {
      name: "qr-late",
      site: { qrLoadMs: 60000 },
      mode: "login",
      timing: { loginTimeoutMs: 3000 },
      prepare(dataDir) {
        fs.writeFileSync(path.join(dataDir, "login-qr.png"), "old");
      },
      check({ result, dataDir, reports }) {
        assert.strictEqual(result.status, "login-timeout");
        const shown = reports.find((item) => item.event === "login-required");
        assert.ok(shown, "应上报 login-required");
        assert.ok(shown.files.includes("login.png"), "上报时应已保存整页截图");
        assert.ok(!shown.files.includes("login-qr.png"), "没有二维码图片时不应留下二维码截图");
        assert.ok(!fs.existsSync(path.join(dataDir, "login.png")), "运行结束后应删除整页截图");
      },
    });

    await scenario("cookies 损坏：备份后照常运行并写入新的 cookies", {
      name: "corrupt",
      site: { loggedIn: true },
      mode: "login",
      prepare(dataDir) {
        fs.writeFileSync(path.join(dataDir, "cookies.json"), "{broken");
      },
      check({ result, dataDir }) {
        assert.strictEqual(result.status, "success");
        const files = fs.readdirSync(dataDir);
        assert.ok(files.some((file) => file.startsWith("cookies.json.corrupt-")), "损坏的 cookies 应被备份");
        assert.ok(Array.isArray(JSON.parse(fs.readFileSync(path.join(dataDir, "cookies.json"), "utf8"))));
      },
    });

    await scenario("阅读：等书架加载后选书（跳过公众号文章）、翻到下一章、读完回到目录，翻动节奏符合配置", {
      name: "reading",
      site: { loggedIn: true, books: 3, mpArticles: 1, shelfLoadMs: 1500, chapters: 2, contentHeight: 1800 },
      values: { selection: 2 },
      timing: { durationMs: 30000, pressIntervalMs: [100, 200] },
      check({ result, events, pushes }) {
        assert.strictEqual(result.status, "success");
        const chapters = events.filter((event) => event.type === "chapter").map((event) => `${event.book}:${event.ch}`);
        assert.strictEqual(chapters[0], "2:1", "应打开书架第 2 本书");
        assert.ok(chapters.includes("2:2"), "应翻到下一章");
        const finishedAt = chapters.indexOf("2:2");
        assert.ok(chapters.slice(finishedAt + 1).includes("2:1"), "读完后应回到目录中的章节");
        assert.ok(countEvents(events, "vertical") >= 1, "应切换到上下滚动模式");
        // 旧版每轮被隐式等待拖到 10-15 秒，30 秒只能翻动两三次
        const presses = countEvents(events, "press");
        assert.ok(presses >= 30, `30 秒内翻动 ${presses} 次，应不少于 30 次`);
        assert.ok(pushes.some((push) => push.title === "WeReadAssistant · 阅读完成"));
        assert.ok(!pushes.some((push) => push.title.endsWith("登录成功")), "登录成功通知默认关闭");
        return `翻动 ${presses} 次`;
      },
    });

    await scenario("目录只有一项时回到该项；截图过小视为白屏并刷新页面，刷新后重新切换到上下滚动模式", {
      name: "single",
      site: { loggedIn: true, chapters: 1, frontMatter: true, contentHeight: 600, resetModeOnReload: true },
      values: (homeUrl) => ({ selection: -1, bookUrl: `${homeUrl}reader?book=1&ch=1`, screenshot: true }),
      timing: { durationMs: 13000, minuteMs: 4000, pressIntervalMs: [300, 500] },
      check({ result, events, dataDir }) {
        assert.strictEqual(result.status, "success");
        assert.ok(events.some((event) => event.type === "chapter" && event.ch === "0"), "应点击目录中唯一的条目");
        assert.ok(fs.existsSync(path.join(dataDir, "screenshot-1.png")));
        assert.ok(countEvents(events, "reload") >= 1, "白屏截图后应刷新页面");
        assert.ok(countEvents(events, "vertical") >= countEvents(events, "reload") + 1, "刷新后应重新切换到上下滚动模式");
      },
    });

    await scenario("单章书、目录中只有当前章节：读完后点当前章节回到开头，正常完成", {
      name: "single-only",
      site: { loggedIn: true, chapters: 1, contentHeight: 600 },
      values: (homeUrl) => ({ selection: -1, bookUrl: `${homeUrl}reader?book=1&ch=1` }),
      timing: { durationMs: 10000, pressIntervalMs: [100, 200] },
      check({ result, events }) {
        assert.strictEqual(result.status, "success");
        const visits = events.filter((event) => event.type === "chapter" && event.ch === "1").length;
        assert.ok(visits >= 2, `读完后应点击当前章节回到开头（进入第 1 章 ${visits} 次）`);
      },
    });

    await scenario("读完后目录中没有章节：连续几次回不到开头后以出错结束，不把停在原处当作正常阅读", {
      name: "no-catalog",
      site: { loggedIn: true, chapters: 1, emptyCatalog: true },
      values: (homeUrl) => ({ selection: -1, bookUrl: `${homeUrl}reader?book=1&ch=1` }),
      timing: { durationMs: 60000, pressIntervalMs: [100, 200], elementWaitMs: 500 },
      check({ result, pushes, dataDir }) {
        assert.strictEqual(result.status, "error");
        assert.match(result.error, /书籍已读完.*连续 3 次无法通过目录回到开头/);
        // 出错时保存当时的页面截图（B12），只允许属主访问
        const errorShot = path.join(dataDir, "error.png");
        assert.ok(fs.existsSync(errorShot), "出错时应保存 error.png");
        assert.strictEqual(fs.statSync(errorShot).mode & 0o777, 0o600);
        assert.ok(pushes.some((push) => push.title.endsWith("运行失败")));
        assert.ok(!pushes.some((push) => push.title.endsWith("阅读完成")));
      },
    });

    await scenario("截图写入失败（截图目录不存在）：阅读照常完成，也不在“阅读完成”之后补报出错", {
      name: "shot-fail",
      site: { loggedIn: true, chapters: 2, contentHeight: 1800 },
      values: (homeUrl) => ({
        selection: -1,
        bookUrl: `${homeUrl}reader?book=1&ch=1`,
        screenshot: true,
      }),
      screenshotDir: (dataDir) => path.join(dataDir, "missing"),
      timing: { durationMs: 9000, minuteMs: 3000, pressIntervalMs: [300, 500] },
      check({ result, pushes }) {
        assert.strictEqual(result.status, "success");
        assert.ok(result.minutes >= 0);
        assert.ok(pushes.some((push) => push.title.endsWith("阅读完成")));
        assert.ok(!pushes.some((push) => push.title.endsWith("运行失败")), "截图失败不应让运行失败");
      },
    });

    // 内置浏览器按账号保留资料目录：同一个数据目录连续运行
    if (BUILTIN && (!ONLY || ONLY === "profile")) {
      const name = "profile";
      const startedAt = Date.now();
      const homeUrl = mock.addScenario(name, { scanOnQr: 1, scanDelayMs: 500, qrExpireMs: 60000 });
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-smoke-profile-"));
      const profile = path.join(dataDir, "profile");
      const config = resolveConfig({ seleniumUrl: "", dataDir, screenshot: false, bookUrl: `${homeUrl}reader?book=1&ch=1` });
      const runLogin = async () => {
        const logs = [];
        const original = { info: console.info, warn: console.warn, error: console.error, debug: console.debug, log: console.log };
        Object.assign(console, Object.fromEntries(Object.keys(original).map((key) => [key, (...args) => logs.push(args.join(" "))])));
        try {
          const result = await runOnce(config, { mode: "login", homeUrl, timing: { ...FAST_TIMING, loginTimeoutMs: 30000 } });
          assert.strictEqual(result.status, "success", logs.join("\n"));
          return logs.join("\n");
        } catch (error) {
          error.capturedLogs = logs;
          throw error;
        } finally {
          Object.assign(console, original);
        }
      };
      const storageVisits = () => mock.events(name).filter((event) => event.type === "storage").map((event) => Number(event.visits));
      // 最近一次打开首页时的浏览器标识：UA 与 Client Hints 是固定的版本，不带 HeadlessChrome
      const assertIdentity = (major) => {
        const home = mock.events(name).filter((event) => event.type === "home").pop();
        assert.ok(home.userAgent.includes(`Chrome/${major}.0.0.0 `), `UA 应为 Chrome/${major}：${home.userAgent}`);
        assert.doesNotMatch(home.userAgent, /Headless/);
        if (home.secChUa) {
          assert.match(home.secChUa, new RegExp(`"Chromium";v="${major}"`), `Sec-CH-UA 应为 ${major}：${home.secChUa}`);
          assert.doesNotMatch(home.secChUa, /Headless/);
        }
      };

      // 第 1 次：扫码登录，新建资料目录（0700），浏览器写入 Last Version
      const first = await runLogin();
      assert.match(first, /新建浏览器资料目录/);
      assert.strictEqual(fs.statSync(profile).mode & 0o777, 0o700);
      assert.ok(fs.existsSync(path.join(profile, "Last Version")), "浏览器应在资料目录中写入 Last Version");
      // 浏览器标识的版本按账号记下（第一次运行时取当前版本）
      const pinned = JSON.parse(fs.readFileSync(path.join(dataDir, "browser.json"), "utf8")).uaMajor;
      assert.match(first, new RegExp(`浏览器标识固定为 Chromium ${pinned}`));
      assertIdentity(pinned);
      // 之后按记下的版本报告，不随浏览器的版本改变
      fs.writeFileSync(path.join(dataDir, "browser.json"), JSON.stringify({ uaMajor: 100 }));

      // 第 2 次：残留的锁文件不影响启动；删掉 cookies.json 后仍是登录状态（来自资料目录），本地存储保留
      fs.symlinkSync("other-host-99999", path.join(profile, "SingletonLock"));
      fs.rmSync(path.join(dataDir, "cookies.json"));
      const second = await runLogin();
      assert.match(second, /浏览器资料中已是登录状态，不再注入 cookies/);
      assert.doesNotMatch(second, /正在查找二维码登录元素/, "第 2 次不应打开登录弹窗");
      assert.ok(storageVisits().some((visits) => visits >= 1), `第 2 次应读到第 1 次写入的本地存储：${storageVisits().join(",")}`);
      assert.ok(fs.existsSync(path.join(dataDir, "cookies.json")), "登录后仍导出 cookies.json 作为备份");
      assertIdentity(100);

      // 第 3 次：资料由更高版本的浏览器写入时先重置，登录状态从 cookies.json 恢复
      fs.writeFileSync(path.join(profile, "Last Version"), "999.0.0.0");
      const third = await runLogin();
      assert.match(third, /浏览器资料目录已重置/);
      assert.match(third, /Cookies loaded successfully/);
      assert.ok(fs.existsSync(`${profile}.broken`), "重置前的资料目录保留为 profile.broken");
      fs.rmSync(dataDir, { recursive: true, force: true });
      const title = "浏览器资料目录：第 2 次运行沿用登录状态与本地存储，残留的锁文件不影响启动；版本更高时重置并从 cookies.json 恢复；浏览器标识的版本按账号固定";
      results.push(title);
      console.log(`✅ ${title}（${Math.round((Date.now() - startedAt) / 1000)} 秒）`);
    }

    // 以下两个场景以子进程方式运行，不经过 runOnce 的场景封装
    const workerScenario = async (title, { name, site, values = () => ({}), mode = "read", timing, run, screenshotDir }) => {
      if (ONLY && ONLY !== name) {
        return;
      }
      const homeUrl = mock.addScenario(name, site);
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `reader-smoke-${name}-`));
      ntfy.requests.length = 0;
      const config = resolveConfig({
        seleniumUrl: SELENIUM_URL,
        dataDir,
        ntfyTopic: "reader_smoke",
        ntfyServer: ntfy.baseUrl,
        screenshot: false,
        accountName: "子进程",
        bookUrl: `${homeUrl}reader?book=1&ch=1`,
        ...values(homeUrl),
      });
      const startedAt = Date.now();
      const shotsDir = screenshotDir ? path.join(dataDir, screenshotDir) : undefined;
      if (shotsDir) {
        fs.mkdirSync(shotsDir);
      }
      const worker = startWorker({ mode, config, homeUrl, timing: { ...FAST_TIMING, ...timing }, screenshotDir: shotsDir });
      let note;
      try {
        note = await run({ worker, events: mock.events(name), pushes: ntfy.requests, dataDir });
      } catch (error) {
        worker.child.kill("SIGKILL");
        error.capturedLogs = [worker.output()];
        throw error;
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
      results.push(title);
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      console.log(`✅ ${title}（${seconds} 秒${note ? `，${note}` : ""}）`);
    };

    await workerScenario("阅读子进程：经 IPC 接收配置，按顺序上报登录、选书、进度与完成事件", {
      name: "worker",
      site: { qrExpireMs: 60000, scanOnQr: 1, scanDelayMs: 6000, chapters: 3, contentHeight: 1800 },
      values: (homeUrl) => ({ selection: -1, bookUrl: `${homeUrl}reader?book=1&ch=1`, screenshot: true }),
      timing: { loginTimeoutMs: 30000, durationMs: 9000, minuteMs: 3000, pressIntervalMs: [300, 500] },
      // 与面板一样指定运行目录，阅读截图写到这里
      screenshotDir: "run",
      async run({ worker, dataDir }) {
        const { code, signal } = await worker.exited;
        assert.deepStrictEqual({ code, signal }, { code: 0, signal: null });
        const names = worker.reported.map((event) => event.event);
        const order = ["started", "session", "login-required", "login-ok", "book-opened", "reading-minute", "done"];
        assert.deepStrictEqual(names.filter((name, i) => name !== names[i - 1]), order);
        const byName = (name) => worker.reported.find((event) => event.event === name).data;
        assert.strictEqual(byName("login-required").url, mock.loginUrlFor("worker", 1));
        assert.strictEqual(byName("book-opened").title, "Mock Book 1");
        const minutes = worker.reported.filter((event) => event.event === "reading-minute").map((event) => event.data);
        // 9 秒、每“分钟” 3 秒：第 3 次可能正好落在结束时刻
        assert.ok(minutes.length >= 2 && minutes.every((data, i) => data.minute === i + 1), "阅读进度应逐分钟上报");
        assert.ok(minutes.every((data) => data.total === 3));
        assert.strictEqual(minutes[0].screenshot, "screenshot-1.png");
        const shotPath = path.join(dataDir, "run", "screenshot-1.png");
        assert.ok(fs.existsSync(shotPath), "截图写入指定的运行目录");
        // 写入的是浏览器返回的完整截图（base64 解码后的 PNG），不是空文件
        const shot = PNG.sync.read(fs.readFileSync(shotPath));
        assert.ok(shot.width > 0 && shot.height > 0, "截图应为可解码的 PNG");
        assert.strictEqual(fs.statSync(shotPath).mode & 0o777, 0o600, "阅读截图只允许属主读写");
        assert.ok(!fs.existsSync(path.join(dataDir, "screenshot-1.png")));
        assert.ok(fs.existsSync(path.join(dataDir, "cookies.json")), "cookies 仍写入账号数据目录");
        assert.ok(await sessionClosed(byName("session").sessionId), "运行结束后应关闭浏览器会话");
        const output = worker.output();
        assert.match(output, /^\[INFO\]\[[^\]]+\]: /m, "日志应带级别与时间");
        assert.match(output, BUILTIN ? /内置浏览器：\S+ \d+\./ : /Selenium 状态（[^）]+）：就绪/, "连接浏览器前记录 Selenium 状态");
        assert.match(output, /Run finished: success/);
        assert.ok(!/[▄▀█]/.test(output), "由面板运行时不在日志中打印二维码");
        // 登录链接只经事件交给面板，不写入日志
        assert.match(output, /已解析登录链接/);
        assert.ok(!output.includes(mock.loginUrlFor("worker", 1)), "日志中不应出现登录链接");
        assert.ok(!output.includes("uid="), "日志中不应出现登录链接中的 uid");
      },
    });

    await workerScenario("阅读子进程：收到 SIGTERM 后关闭浏览器并退出，不上报失败、不发送失败通知", {
      name: "worker-stop",
      site: { loggedIn: true, books: 2, chapters: 3, contentHeight: 1800 },
      timing: { durationMs: 120000, minuteMs: 2000, pressIntervalMs: [8000, 10000] },
      async run({ worker, pushes }) {
        await until(() => worker.reported.some((event) => event.event === "reading-minute"), 30000, "没有开始阅读");
        // 等这一轮的页面操作做完，在两次翻动之间的等待中停止
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const stopAt = Date.now();
        worker.child.kill("SIGTERM");
        const { code, signal } = await worker.exited;
        const seconds = (Date.now() - stopAt) / 1000;
        assert.deepStrictEqual({ code, signal }, { code: 0, signal: null });
        // 翻动间隔为 8–10 秒，停止应打断等待而不是等到下一轮
        assert.ok(seconds < 4, `从 SIGTERM 到退出用了 ${seconds} 秒`);
        const names = worker.reported.map((event) => event.event);
        assert.ok(!names.includes("error") && !names.includes("done"), `不应上报结果：${names.join(",")}`);
        const { sessionId } = worker.reported.find((event) => event.event === "session").data;
        assert.ok(await sessionClosed(sessionId), "停止后应关闭浏览器会话");
        const output = worker.output();
        assert.match(output, /收到 SIGTERM，停止运行/);
        assert.match(output, /Browser closed\./);
        assert.match(output, /Run finished: stopped/);
        assert.ok(!pushes.some((push) => push.title.endsWith("运行失败")), "停止不应发送失败通知");
        return `${seconds.toFixed(1)} 秒内退出`;
      },
    });

    // 一个没有程序监听的端口
    const closedPort = await new Promise((resolve) => {
      const server = http.createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    await workerScenario("阅读子进程：连不上 Selenium 时上报写明地址与原因的错误，日志中不出现地址里的密码", {
      name: "worker-no-selenium",
      site: {},
      values: () => ({ seleniumUrl: `http://robot:pw-9527@127.0.0.1:${closedPort}` }),
      async run({ worker, pushes }) {
        const { code, signal } = await worker.exited;
        assert.deepStrictEqual({ code, signal }, { code: 0, signal: null });
        const error = worker.reported.find((event) => event.event === "error");
        assert.ok(error, "应上报错误");
        assert.strictEqual(
          error.data.message,
          `无法连接 Selenium（http://127.0.0.1:${closedPort}）：连接被拒绝（ECONNREFUSED），请确认 Selenium 正在运行、地址正确`
        );
        const output = worker.output();
        assert.match(output, new RegExp(`Selenium 状态（http://127\\.0\\.0\\.1:${closedPort}）：无法连接，连接被拒绝（ECONNREFUSED）`));
        assert.ok(!output.includes("pw-9527"), "日志中不应出现 Selenium 地址里的密码");
        assert.ok(pushes.some((push) => push.title.endsWith("运行失败")), "应发送失败通知");
      },
    });

    console.log(`\n阅读流程 smoke 全部通过（${results.length} 个场景）`);
  } finally {
    await mock.close();
    await ntfy.close();
  }
}

main().catch((error) => {
  console.error(`阅读流程 smoke 失败: ${error.message}`);
  if (error.capturedLogs) {
    console.error("捕获的日志:");
    console.error(error.capturedLogs.join("\n"));
  }
  process.exit(1);
});
