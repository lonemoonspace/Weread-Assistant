#!/usr/bin/env node
/**
 * 面板页面 smoke 测试：启动面板（用桩子进程代替阅读子进程），用浏览器走通各个页面并截图。
 * 检查页面内容与操作结果、浏览器控制台没有错误（包括 CSP 拦截），手机宽度下页面没有横向滚动。
 * 不访问微信读书。
 *
 * 用法: SELENIUM_URL=http://localhost:4444 node scripts/ui-smoke.js
 *   SELENIUM_URL 默认 http://localhost:4444，也可以直接指向 chromedriver（如 http://localhost:9515）。
 *   UI_SMOKE_SCREENSHOTS=<目录> 截图保存位置，默认在系统临时目录下新建。
 *   浏览器需要能访问本机的面板；Selenium 跑在容器里时用 --network host 启动，
 *   或通过 PANEL_HOST_FOR_BROWSER 指定浏览器访问本机时使用的地址。
 *   passkey 部分用浏览器的虚拟认证器，面板地址为 http://localhost:<端口>/（WebAuthn 不接受 IP 地址），
 *   因此只在浏览器与面板在同一台机器上（PANEL_HOST_FOR_BROWSER 为默认值）时进行。
 */

const assert = require("assert");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { Builder, By, Key, error: webdriverError, logging, until } = require("selenium-webdriver");
const chrome = require("selenium-webdriver/chrome");
const { Protocol, Transport, VirtualAuthenticatorOptions } = require("selenium-webdriver/lib/virtual_authenticator");

const { startPanel } = require(path.resolve(__dirname, "..", "src", "panel", "server"));
const { dateInZone } = require(path.resolve(__dirname, "..", "src", "panel", "dates"));
const { startMockOfficial } = require("./fixtures/mock-official");
const { startMockSelenium } = require("./fixtures/mock-selenium");
const { minutesFrom, writeRun } = require("./fixtures/run-records");

const SELENIUM_URL = process.env.SELENIUM_URL || "http://localhost:4444";
const BROWSER_HOST = process.env.PANEL_HOST_FOR_BROWSER || "127.0.0.1";
const STUB_WORKER = path.resolve(__dirname, "fixtures", "stub-worker.js");
const SHOTS = process.env.UI_SMOKE_SCREENSHOTS || fs.mkdtempSync(path.join(os.tmpdir(), "ui-smoke-"));
fs.mkdirSync(SHOTS, { recursive: true });
const TIMEZONE = "Asia/Shanghai";
const NEW_PASSWORD = "new-password-123";

// ---------- 面板与数据 ----------

const OFFICIAL_KEY = "wrk-ui-smoke-key-123456";
const NOTE_BOOKS = [
  {
    bookId: "100001",
    title: "测试之书",
    author: "某作者",
    sort: 1763000000,
    noteCount: 2,
    reviewCount: 1,
    readingProgress: 42,
    chapters: [
      { chapterUid: 1, chapterIdx: 1, title: "第一章" },
      { chapterUid: 2, chapterIdx: 2, title: "第二章" },
    ],
    bookmarks: [
      { bookmarkId: "b1", bookId: "100001", chapterUid: 1, markText: "第一段划线", createTime: 1762000000, type: 1, range: "10-20", colorStyle: 1 },
      { bookmarkId: "b2", bookId: "100001", chapterUid: 2, markText: "第二段划线", createTime: 1762100000, type: 1, range: "5-9", colorStyle: 2 },
    ],
    reviews: [
      { reviewId: "r1", content: "我的想法", abstract: "第一段划线", range: "10-20", chapterUid: 1, chapterIdx: 1, createTime: 1762000100, star: -1 },
    ],
  },
  // 另外两本书比“测试之书”早，按最近笔记排序时在它后面；笔记条数更多，按笔记最多排序时在前面。
  // “将删除之书”在书库用例中从模拟网关删掉后重新同步，变为“已没有笔记”，在任何排序下都排在最后
  plainBook("100002", "第二本书", 1762500000, 4),
  plainBook("100003", "将删除之书", 1761000000, 5),
];

// 只有一章、只有划线的书
function plainBook(bookId, title, sort, count) {
  return {
    bookId,
    title,
    author: "另一作者",
    sort,
    noteCount: count,
    reviewCount: 0,
    chapters: [{ chapterUid: 1, chapterIdx: 1, title: "序章" }],
    bookmarks: Array.from({ length: count }, (_, i) => ({
      bookmarkId: `${bookId}-${i}`,
      bookId,
      chapterUid: 1,
      markText: `${title}的句子 ${i + 1}`,
      createTime: sort - 1000 + i,
      type: 1,
      range: `${i * 10}-${i * 10 + 5}`,
      colorStyle: 1,
    })),
    reviews: [],
  };
}

async function startSeededPanel() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-smoke-data-"));
  // 面板查询的 Selenium 状态来自模拟的 Selenium（运行使用桩子进程，不连接它）
  const selenium = await startMockSelenium();
  // 微信读书官方 API 的模拟网关：笔记页面同步的数据来自这里
  const official = await startMockOfficial({ key: OFFICIAL_KEY, data: { books: NOTE_BOOKS } });
  const panel = await startPanel({
    port: 0,
    host: "0.0.0.0",
    basePath: "/",
    trustProxy: false,
    publicUrl: "",
    password: "",
    dataDir,
    seleniumUrl: selenium.url,
    runner: { workerPath: STUB_WORKER, killTimeoutMs: 500 },
    // 计划器不在测试期间自动补跑，页面上的运行只来自测试步骤
    planner: { startupDelayMs: 60 * 60 * 1000 },
    officialApi: { gatewayUrl: official.url, retryDelayMs: 1 },
    // 全局默认配置中会填写 Bark Key：同步失败通知与每周阅读报告不真的发送
    notes: { delayMs: 0, notify: async () => {} },
    reports: { send: async () => {} },
  });
  const base = `http://127.0.0.1:${panel.port}/`;
  let cookie = "";
  const call = async (method, urlPath, body) => {
    const headers = { Cookie: cookie };
    if (method !== "GET") {
      headers["X-WA-Request"] = "1";
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(base + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      cookie = setCookie.split(";")[0];
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
  await call("POST", "api/auth/login", { password: panel.generatedPassword });
  await call("POST", "api/accounts", { id: "ok-1", name: "小明" });
  await call("PATCH", "api/accounts/ok-1", { overrides: { wereadApiKey: OFFICIAL_KEY } });
  await call("POST", "api/accounts", { id: "qr-1", name: "扫码测试" });
  await call("POST", "api/accounts", { id: "slow-1", name: "长时间阅读" });
  await call("PUT", "api/accounts/ok-1/schedules", {
    schedules: [
      { type: "daily", times: ["06:00", "18:30"] },
      { type: "interval", hours: 6, minute: 15, enabled: false },
    ],
  });

  // 本月之前的每一天都有阅读记录（第 3 天只读了 3 分钟），挑战从本月 1 日开始
  const today = dateInZone(new Date(), TIMEZONE);
  const monthStart = `${today.slice(0, 7)}-01`;
  await call("PATCH", "api/accounts/ok-1", { challenge: { type: "month", startDate: monthStart } });
  for (let day = 1; day < Number(today.slice(8)); day += 1) {
    const date = `${today.slice(0, 7)}-${String(day).padStart(2, "0")}`;
    const start = `${date}T01:00:00.000Z`;
    writeRun(dataDir, "ok-1", { queuedAt: start, marks: minutesFrom(start, day === 3 ? 3 : 68), endedAt: start });
  }
  return { panel, selenium, official, dataDir, call, base: `http://${BROWSER_HOST}:${panel.port}/` };
}

// ---------- 浏览器 ----------

async function createDriver({ mobile = false } = {}) {
  const options = new chrome.Options();
  options.addArguments("--no-sandbox", "--disable-dev-shm-usage", "--lang=zh-CN");
  if (mobile) {
    options.setMobileEmulation({ deviceMetrics: { width: 390, height: 844, pixelRatio: 2 } });
  }
  const prefs = new logging.Preferences();
  prefs.setLevel(logging.Type.BROWSER, logging.Level.ALL);
  options.setLoggingPrefs(prefs);
  const driver = await new Builder().usingServer(SELENIUM_URL).forBrowser("chrome").setChromeOptions(options).build();
  await driver.manage().setTimeouts({ implicit: 0 });
  if (!mobile) {
    await driver.manage().window().setRect({ width: 1280, height: 1000 });
  }
  return driver;
}

function helpers(driver, prefix) {
  const shots = [];
  const h = {
    async shot(name) {
      const file = path.join(SHOTS, `${prefix}${name}.png`);
      fs.writeFileSync(file, await driver.takeScreenshot(), "base64");
      shots.push(file);
    },
    shots,
    async open(base, hash = "") {
      await driver.get(base + hash);
    },
    async go(hash) {
      await driver.executeScript("location.hash = arguments[0]", hash);
    },
    async waitFor(css, timeout = 10000) {
      return driver.wait(until.elementLocated(By.css(css)), timeout, `等待元素 ${css}`);
    },
    // 等待过程中页面可能跳转或重新渲染（例如登录后从登录页进入面板），找到的元素失效时重新查找
    async waitText(css, text, timeout = 10000) {
      let found;
      await driver.wait(
        async () => {
          for (const el of await driver.findElements(By.css(css))) {
            let content;
            try {
              content = await el.getText();
            } catch (e) {
              if (e instanceof webdriverError.StaleElementReferenceError) {
                return false;
              }
              throw e;
            }
            if (content.includes(text)) {
              found = el;
              return true;
            }
          }
          return false;
        },
        timeout,
        `等待 ${css} 中出现“${text}”`
      );
      return found;
    },
    async button(text, scope = driver) {
      for (const el of await scope.findElements(By.css("button, a[role=button]"))) {
        if ((await el.getText()).trim() === text && (await el.isDisplayed())) {
          return el;
        }
      }
      throw new Error(`找不到按钮“${text}”`);
    },
    // 点击前滚动到页面中间，避免被底部提示条挡住
    async click(el) {
      await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' })", el);
      await el.click();
    },
    async clickButton(text, scope) {
      await h.click(await h.button(text, scope));
    },
    async card(name) {
      for (const card of await driver.findElements(By.css(".account-card"))) {
        if ((await card.findElement(By.css(".account-name")).getText()) === name) {
          return card;
        }
      }
      throw new Error(`找不到账号卡片“${name}”`);
    },
    async type(el, text) {
      await el.sendKeys(Key.chord(Key.CONTROL, "a"), Key.BACK_SPACE, text);
    },
    // 展开表单中折叠的分组
    async openGroup(label) {
      for (const summary of await driver.findElements(By.css("details > summary"))) {
        if ((await summary.getText()).trim() === label) {
          const details = await summary.findElement(By.xpath(".."));
          if ((await details.getAttribute("open")) === null) {
            await h.click(summary);
          }
          return;
        }
      }
      throw new Error(`找不到分组“${label}”`);
    },
    // 包含该标签文字的表单项
    async field(label, scope = driver) {
      for (const el of await scope.findElements(By.css(".field"))) {
        if ((await el.findElement(By.css("label")).getText()) === label) {
          return el;
        }
      }
      throw new Error(`找不到表单项“${label}”`);
    },
    // 桌面宽度下，调度规则、分段阅读与每日目标各自一行的输入框上下对齐（标签折行时也一样），两个框能放下 4 位数
    async fieldsAligned() {
      const rows = await driver.executeScript(`
        return [...document.querySelectorAll(".rule-fields")].map((row) =>
          [...row.querySelectorAll("input, select")].map((el) => {
            const { top, bottom } = el.getBoundingClientRect();
            return [top, bottom];
          })
        );
      `);
      assert.ok(rows.length >= 3);
      const clipped = await driver.executeScript(`
        return [...document.querySelectorAll(".range-inputs input")].filter((el) => {
          const value = el.value;
          el.value = "1440";
          const overflow = el.scrollWidth > el.clientWidth;
          el.value = value;
          return overflow;
        }).length;
      `);
      assert.strictEqual(clipped, 0, "两个框应能看全 4 位数");
      for (const row of rows) {
        for (const [top, bottom] of row) {
          assert.ok(Math.abs(top - row[0][0]) <= 1 && Math.abs(bottom - row[0][1]) <= 1, `输入框没有对齐：${JSON.stringify(row)}`);
        }
      }
    },
    async noHorizontalScroll(page) {
      const [scrollWidth, innerWidth] = await driver.executeScript(
        "return [document.documentElement.scrollWidth, window.innerWidth]"
      );
      assert.ok(scrollWidth <= innerWidth + 1, `${page}：页面宽度 ${scrollWidth} 超出窗口 ${innerWidth}`);
    },
    async imagesLoaded(css) {
      await driver.wait(
        () => driver.executeScript(
          "const imgs = [...document.querySelectorAll(arguments[0])]; return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0)",
          css
        ),
        10000,
        `等待图片 ${css} 加载完成`
      );
    },
    async consoleErrors() {
      const entries = await driver.manage().logs().get(logging.Type.BROWSER);
      return entries.filter((entry) => entry.level.value >= logging.Level.WARNING.value).map((entry) => entry.message);
    },
  };
  return h;
}

async function login(h, base, password) {
  await h.open(base, "login");
  await h.waitFor("#login-form");
  const input = await h.waitFor("#password");
  await input.sendKeys(password, Key.ENTER);
  await h.waitFor(".main-nav");
}

// 退出登录在右上角的账号菜单中
async function logout(h) {
  await h.click(await h.waitFor(".account-menu summary"));
  await h.clickButton("退出登录", await h.waitFor(".account-menu .menu-panel"));
}

// ---------- 桌面 ----------

async function desktop(env, h, driver, results) {
  const { base, call, dataDir, panel, selenium } = env;
  const step = (name) => {
    results.push(name);
    console.log(`✅ ${name}`);
  };

  await h.open(base, "login");
  await h.waitFor("#login-form");
  await h.shot("01-login");
  const wrong = await h.waitFor("#password");
  await wrong.sendKeys("wrong-password", Key.ENTER);
  await h.waitText("#message", "密码错误");
  // 密码错误时接口返回 401，浏览器会记一条请求失败；只允许这一条
  const expected = await h.consoleErrors();
  assert.ok(expected.every((line) => /api\/auth\/login .*401/.test(line)), `登录页不应有其他错误：\n${expected.join("\n")}`);
  await login(h, base, panel.generatedPassword);
  // 登录后进入读书日记；自动阅读在“设置”中
  await h.waitText("main .page-title", "读书日记");
  await h.waitText(".main-nav a[aria-current=page]", "日记");
  await h.waitText(".checkin-dot", "未打卡");
  await h.go("#/settings/reading");
  await h.waitText(".settings-nav a[aria-current=page]", "自动阅读");
  await h.waitFor(".account-card");
  assert.strictEqual((await driver.findElements(By.css(".account-card"))).length, 3);
  await h.waitText(".account-card", "下次运行");
  await h.waitText(".selenium-card", "就绪");
  await h.waitText(".selenium-card", "已用 0/1 个会话");
  await h.shot("02-overview");
  step("登录与自动阅读：密码错误有提示；登录后进入读书日记，顶栏显示打卡小圆点；设置 › 自动阅读显示 Selenium 状态、3 个账号卡片、今日分钟数与下次运行时间");

  // 外观：右上角菜单中切换深色、跟随系统
  const themeOf = () => driver.executeScript("return document.documentElement.getAttribute('data-theme')");
  await h.click(await h.waitFor(".account-menu summary"));
  await h.clickButton("深色", await h.waitFor(".account-menu .menu-themes"));
  assert.strictEqual(await themeOf(), "dark");
  await h.shot("02c-overview-dark");
  await h.click(await h.waitFor(".account-menu summary"));
  await h.clickButton("跟随系统", await h.waitFor(".account-menu .menu-themes"));
  assert.strictEqual(await themeOf(), null);
  step("外观：账号菜单中切换深色与跟随系统");

  assert.strictEqual((await driver.findElements(By.css(".vnc-link"))).length, 0, "未设置 noVNC 地址时不显示链接");
  selenium.state.used = 1;
  await h.clickButton("刷新", await h.waitFor(".selenium-card"));
  await h.waitText(".selenium-card .badge", "会话已满");
  await h.waitText(".selenium-card", "其中 1 个会话不属于面板正在进行的运行");
  selenium.state.availability = "DOWN";
  await h.clickButton("刷新", await h.waitFor(".selenium-card"));
  await h.waitText(".selenium-card .alert-warn", "Selenium 未就绪：Selenium Grid not ready。");
  selenium.state.availability = "UP";
  await selenium.stop();
  await h.clickButton("刷新", await h.waitFor(".selenium-card"));
  await h.waitText(".selenium-card .alert-error", "无法连接 Selenium：连接被拒绝");
  await h.waitText(".selenium-card .alert-error", "改用内置浏览器时把该地址清空");
  await h.waitText(".selenium-card .badge", "无法连接");
  await h.shot("02b-overview-selenium-down");
  await selenium.start();
  selenium.state.used = 0;
  await h.clickButton("刷新", await h.waitFor(".selenium-card"));
  await h.waitText(".selenium-card .badge", "就绪");
  assert.strictEqual((await driver.findElements(By.css(".selenium-card .alert-error"))).length, 0, "恢复后不再提示无法连接");
  step("Selenium 状态：会话被占用时显示会话已满与不属于面板的会话；节点不可用时显示未就绪；Selenium 停止后显示无法连接与处理办法，恢复后刷新即就绪");

  await h.clickButton("仅登录", await h.card("扫码测试"));
  const qr = await h.waitFor(".scan-card img.qr");
  assert.match(await qr.getAttribute("src"), /^data:image\/gif;base64,/);
  await h.waitText(".scan-card", "扫码测试 需要扫码登录");
  await h.button("复制登录链接");
  await h.shot("03-overview-scan");
  // 其他页面顶部提示需要扫码，点击进入该账号的实时页面
  await h.go("#/library");
  await h.waitText(".scan-banner", "扫码测试 需要扫码登录微信读书");
  await h.click(await h.waitText(".scan-banner a", "去扫码"));
  await h.go("#/accounts/qr-1/live");
  await h.waitFor(".live .qr-login img.qr");
  await h.waitText(".live-status", "等待扫码");
  // 没有截图时日志面板占满整行
  const [gridWidth, logWidth] = await driver.executeScript(
    "return [document.querySelector('.live-grid').clientWidth, document.querySelector('.log-panel').clientWidth]"
  );
  assert.ok(logWidth >= gridWidth - 2, `没有截图时日志宽度 ${logWidth} 应占满 ${gridWidth}`);
  assert.match(await driver.getTitle(), /^扫码测试 · 实时 · WeReadAssistant$/);
  await h.shot("04-live-scan");
  await h.clickButton("停止");
  await h.waitText(".live-status", "已停止");
  step("扫码：需要扫码的账号在自动阅读页置顶显示本地生成的二维码与复制按钮，其他页面顶部提示，实时页面同样显示；停止后状态为已停止");

  // 二维码解析不出登录链接时显示阅读浏览器中的二维码截图，没有复制按钮
  await call("POST", "api/accounts", { id: "qrimg-1", name: "截图扫码" });
  await call("POST", "api/accounts/qrimg-1/runs", { mode: "login" });
  await h.go("#/accounts/qrimg-1/live");
  await h.waitText(".live-status", "等待扫码");
  const qrShot = await h.waitFor(".live .qr-login .qr-shot img");
  assert.match(await qrShot.getAttribute("src"), /\/api\/accounts\/qrimg-1\/login-qr\?t=/);
  await h.imagesLoaded(".live .qr-login .qr-shot img");
  assert.match(await (await h.waitFor(".live .qr-login a.qr-shot")).getAttribute("href"), /\/api\/accounts\/qrimg-1\/login-qr\?t=/, "可点击查看原图");
  await h.waitText(".live .qr-login", "未能从二维码中解析出登录链接");
  assert.strictEqual((await driver.findElements(By.xpath("//div[contains(@class, 'qr-login')]//button"))).length, 0, "没有登录链接时不显示复制按钮");
  await h.shot("04b-live-scan-screenshot");
  await h.clickButton("停止");
  await h.waitText(".live-status", "已停止");
  await call("DELETE", "api/accounts/qrimg-1", { deleteData: true });
  step("扫码：解析不出登录链接时显示阅读浏览器中的二维码截图");

  await h.go("#/accounts/ok-1/live");
  await h.clickButton("立即运行");
  await h.waitText(".live-status", "成功");
  await h.imagesLoaded(".screenshot img");
  await h.waitText("pre.log", "运行结束：成功");
  await h.waitText("pre.log", "加入队列：手动触发（读 30 分钟），阅读");
  await h.shot("05-live-done");
  step("实时：立即运行后显示状态、最新截图与实时日志，结束后显示结果");

  await h.go("#/accounts/slow-1/live");
  await h.clickButton("立即运行");
  await h.waitText(".reading", "正在读《测试书》第");
  await h.waitFor(".live progress");
  await h.shot("06-live-reading");
  await h.clickButton("停止");
  await h.waitText(".live-status", "已停止");
  step("实时：阅读中显示书名、进度条与日志；停止后状态更新");

  await h.go("#/accounts/ok-1/history");
  const firstRow = await h.waitFor("table.history tbody tr");
  await h.waitText("table.history", "成功");
  await h.clickButton("截图 2", firstRow);
  await h.imagesLoaded(".gallery img");
  await h.shot("07-history-screenshots");
  await h.clickButton("日志", firstRow);
  await h.waitText("tr.expanded pre.log", "[PANEL]");
  await h.button("下载日志").catch(() => h.waitText("tr.expanded a", "下载日志"));
  await h.shot("08-history-log");
  step("历史：运行列表显示结果与分钟数，可展开查看截图与日志");

  await h.go("#/accounts/ok-1/calendar");
  await h.waitFor(".calendar .day");
  await h.waitText(".challenge", "月卡");
  await h.waitText(".challenge", "已打卡");
  const today = dateInZone(new Date(), TIMEZONE);
  if (Number(today.slice(8)) > 1) {
    assert.ok((await driver.findElements(By.css(".calendar .day.checked"))).length >= 1, "应有已打卡的日期");
  }
  assert.strictEqual((await driver.findElements(By.css(".calendar .weekday"))).length, 7);
  await h.waitFor(".calendar .day.today");
  await h.shot("09-calendar");
  step("打卡日历：按月显示每天的分钟数与打卡状态，今天高亮，显示月卡进度");

  // 旧地址（账号页的“笔记”）跳到书库
  await h.go("#/accounts/ok-1/notes");
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/library"), 10000, "旧的笔记地址应跳到书库");
  await h.clickButton("立即同步");
  await h.waitText(".book-list", "测试之书");
  // 宽屏三栏：没有选书时打开第一本
  await h.waitText(".notes-book-head", "读到 42%");
  await h.waitText(".library-chapters", "第一章");
  await h.type(await h.waitFor("input[aria-label='搜索笔记']"), "想法");
  await h.waitText(".notes-search mark", "想法");
  await h.waitText(".notes-search", "第一章");
  await h.shot("09a-notes-search");
  await h.click(await h.waitText(".notes-search a", "测试之书"));
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/library/100001"), 10000, "点搜索结果中的书名应打开这本书");
  await h.waitText(".notes-chapter h3", "第一章");
  await h.waitText(".note-entry .note-text", "第一段划线");
  await h.waitText(".note-entry .note-review", "我的想法");
  await h.waitText(".notes-book", "下载 Markdown");
  // 按章节查看
  await h.click(await h.waitText(".library-chapters .chapter-item", "第二章"));
  await h.waitText(".notes-heading", "第二章");
  await h.waitText(".note-entry .note-text", "第二段划线");
  assert.strictEqual((await driver.findElements(By.css(".notes-chapter h3"))).length, 0, "只看一章时不重复显示章节标题");
  // 复制本章：剪贴板中是这一章的标题与划线（替换 writeText 记下写入的文字）
  await driver.executeScript("window.__copied = null; navigator.clipboard.writeText = async (text) => { window.__copied = text; };");
  await h.clickButton("复制本章");
  await h.waitText(".notice", "已复制本章笔记");
  const copied = await driver.executeScript("return window.__copied");
  assert.strictEqual(copied, "## 第二章\n\n> 第二段划线\n", "复制本章的内容");
  await h.shot("09a-notes-book");
  step("书库：立即同步后显示书单，宽屏时打开第一本；搜索划线与想法并标出关键词；点结果打开这本书，按章节显示与筛选划线与想法；复制本章的内容");

  // 排序与重新同步：书单重排后打开的书不变；选中的章节没有了时回到“全部”；已没有笔记的书标出并排在最后
  const bookTitles = async () => {
    const titles = [];
    for (const el of await driver.findElements(By.css(".book-list .book-item .book-title"))) {
      titles.push(await el.getText());
    }
    return titles;
  };
  await h.go("#/library");
  await h.waitText(".notes-book-head", "读到 42%");
  assert.deepStrictEqual(await bookTitles(), ["测试之书", "第二本书", "将删除之书"], "默认按最近笔记排序");
  await driver.findElement(By.css("select.sort-select")).sendKeys("笔记最多");
  await driver.wait(async () => (await bookTitles())[0] === "将删除之书", 5000, "按笔记最多排序");
  assert.deepStrictEqual(await bookTitles(), ["将删除之书", "第二本书", "测试之书"]);
  await h.waitText(".book-item[aria-current=page]", "测试之书");
  await h.waitText(".notes-book-head", "读到 42%");
  await h.click(await h.waitText(".library-chapters .chapter-item", "第二章"));
  await h.waitText(".notes-heading", "第二章");
  // 在微信读书中删掉“测试之书”第二章的划线与“将删除之书”的全部笔记，“第二本书”变为最近有笔记的书
  const firstBook = NOTE_BOOKS[0];
  const otherBook = NOTE_BOOKS[1];
  const removedBook = NOTE_BOOKS.splice(2, 1)[0];
  const secondMark = firstBook.bookmarks.splice(1, 1)[0];
  firstBook.noteCount = 1;
  otherBook.sort = 1764000000;
  await h.clickButton("立即同步");
  await h.waitText(".book-item.removed", "已没有笔记");
  assert.deepStrictEqual(await bookTitles(), ["第二本书", "测试之书", "将删除之书"], "已没有笔记的书排在最后");
  await h.waitText(".book-item[aria-current=page]", "测试之书");
  await h.waitText(".library-chapters .chapter-item[aria-pressed=true]", "全部");
  await h.waitText(".notes-chapter h3", "第一章");
  await h.shot("09a-notes-removed");
  // 读书日记不含已经删光笔记的书（恢复后的读书日记用例中它会出现）
  await h.go("#/");
  await h.waitText(".journal-card .journal-text", "第一段划线");
  assert.ok(!(await driver.findElement(By.css(".journal-main")).getText()).includes("将删除之书"), "读书日记不应包含已经删光笔记的书");
  await h.go("#/library");
  await h.waitFor(".book-item.removed");
  // 恢复数据，后面的用例按原来的三本书
  NOTE_BOOKS.splice(2, 0, removedBook);
  firstBook.bookmarks.splice(1, 0, secondMark);
  firstBook.noteCount = 2;
  otherBook.sort = 1762500000;
  await h.clickButton("立即同步");
  await driver.wait(async () => (await driver.findElements(By.css(".book-item.removed"))).length === 0, 10000, "恢复后没有已删除的书");
  await driver.findElement(By.css("select.sort-select")).sendKeys("最近笔记");
  await driver.wait(async () => (await bookTitles())[0] === "测试之书", 5000, "恢复后按最近笔记排序");
  // 搜索时点书单中的书：清空搜索并打开这本书
  await h.type(await h.waitFor("input[aria-label='搜索笔记']"), "第二本");
  await h.waitText(".notes-search", "包含“第二本”的笔记");
  await h.click(await h.waitText(".book-list .book-item", "第二本书"));
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/library/100002"), 10000, "点书单中的书应打开这本书");
  await h.waitText(".notes-book-head", "第二本书");
  assert.strictEqual(await (await h.waitFor("input[aria-label='搜索笔记']")).getAttribute("value"), "", "打开书后清空搜索");
  step("书库：改变排序或同步后书单重排时打开的书不变；重新同步后已没有笔记的书标出并排在最后（读书日记中不再出现），选中的章节没有了时回到全部；搜索时点书单中的书清空搜索并打开这本书");

  // 读书日记：同步后按日期显示笔记，点书名打开书库中的这本书
  await h.go("#/");
  await h.waitText(".journal-card .journal-text", "第一段划线");
  await h.waitText(".journal-card .journal-thought", "我的想法");
  await h.waitText(".journal-day .day-summary", "条");
  assert.strictEqual((await driver.findElements(By.css(".note-heat-cell"))).length, 84, "笔记日历是最近 12 周");
  await h.waitText(".journal-head .page-title", "小明");
  await h.waitText(".journal-card .journal-book", "将删除之书");
  await h.shot("09a-journal");
  await h.click(await h.waitText(".journal-card .journal-book", "测试之书"));
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/library/100001"), 10000, "点书名应打开书库中的这本书");
  step("读书日记：标题显示账号名，按日期显示笔记与笔记日历，点书名打开书库中的这本书");

  // 旧地址带 bookId 时跳到书库中的这本书
  await h.go("#/settings/reading");
  await h.waitFor(".account-card");
  await h.go("#/accounts/ok-1/notes/100001");
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/library/100001"), 10000, "旧的笔记地址应跳到书库中的这本书");
  await h.waitText(".notes-book-head", "测试之书");
  await h.waitText(".note-entry .note-text", "第一段划线");
  // 账号菜单切换账号：书库中打开着一本书时回到书单；账号页打开新账号的同一页面；打开账号页时顶栏跟随
  const menuAccount = async (name) =>
    driver.wait(async () => (await (await h.waitFor(".account-menu summary")).getAttribute("aria-label")) === `账号：${name}`, 10000, `顶栏账号应为 ${name}`);
  const chooseAccount = async (name) => {
    await h.click(await h.waitFor(".account-menu summary"));
    await h.click(await h.waitText(".account-menu .menu-panel button.menu-item", name));
  };
  await menuAccount("小明");
  await chooseAccount("扫码测试");
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/library"), 10000, "书库中切换账号后应回到书单");
  await menuAccount("扫码测试");
  await h.go("#/accounts/ok-1/history");
  await menuAccount("小明");
  await chooseAccount("长时间阅读");
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/accounts/slow-1/history"), 10000, "账号页中切换账号后应打开新账号的同一页面");
  await menuAccount("长时间阅读");
  await h.waitText(".settings-nav a[aria-current=page]", "长时间阅读");
  // 新建账号页不高亮设置中的分组
  await h.go("#/accounts/new");
  await h.waitText("main", "账号 ID");
  assert.strictEqual((await driver.findElements(By.css(".settings-nav a[aria-current=page]"))).length, 0, "新建账号页不应高亮设置分组");
  await h.go("#/accounts/ok-1/live");
  await menuAccount("小明");
  step("账号切换：旧笔记地址带书时跳到这本书；书库中切换账号回到书单，账号页中切换打开新账号的同一页面，打开账号页时顶栏跟随；新建账号页不高亮分组");

  await h.go("#/stats/ok-1");
  await h.waitFor(".heatmap rect");
  await h.waitText(".metrics-grid", "连续打卡");
  assert.strictEqual((await driver.findElements(By.css(".heatmap rect"))).length, 365, "热力图为最近一年每天一格");
  assert.strictEqual((await driver.findElements(By.css(".bar-chart rect.bar-checked, .bar-chart rect.bar-partial"))).length, 30);
  await h.waitText(".chart-card", "运行情况");
  await h.noHorizontalScroll("stats");
  await h.shot("09b-stats");
  await driver.executeScript("document.documentElement.dataset.theme = 'dark'");
  await h.shot("09c-stats-dark");
  await driver.executeScript("delete document.documentElement.dataset.theme");
  step("报告：概览数字、近 30 天柱状图、年度热力图与运行情况，浅色与深色主题");

  await h.go("#/accounts/ok-1/schedules");
  await h.waitText(".schedule-rule", "每天 06:00、18:30");
  await h.clickButton("添加规则");
  const rules = await driver.findElements(By.css(".schedule-rule"));
  assert.strictEqual(rules.length, 3);
  await h.type(await rules[2].findElement(By.css("input")), "07:30");
  // 每次读的分钟数分最少、最多两个框
  await h.type(await rules[2].findElement(By.css("input[aria-label='每次最少读（分钟）']")), "20");
  await h.type(await rules[2].findElement(By.css("input[aria-label='每次最多读（分钟）']")), "40");
  await h.clickButton("预览运行时间");
  await h.waitText(".schedule-rule", "每天 07:30，每次读 20–40 分钟：接下来");
  await h.clickButton("保存");
  await h.waitText(".notice", "调度已保存");
  const savedRules = (await call("GET", "api/accounts/ok-1/schedules")).schedules;
  assert.strictEqual(savedRules.length, 3);
  assert.deepStrictEqual([savedRules[2].minutes, savedRules[2].maxMinutes], [20, 40]);
  await h.shot("10-schedules");
  await h.waitText(".split-card", "每天读");
  for (const width of [1280, 1040]) {
    await driver.manage().window().setRect({ width, height: 1000 });
    await h.fieldsAligned();
  }
  await h.shot("10a-schedules-narrow");
  await driver.manage().window().setRect({ width: 1280, height: 1000 });
  // 有未保存的修改时离开需要确认：取消则留在调度页，确认后离开且不保存
  const edited = (await driver.findElements(By.css(".schedule-rule")))[2];
  await h.type(await edited.findElement(By.css("input")), "07:45");
  await h.waitText("main", "有未保存的修改");
  for (const accept of [false, true]) {
    await h.go("#/accounts/ok-1/config");
    await driver.wait(until.alertIsPresent(), 5000, "离开前应提示未保存的修改");
    const alert = await driver.switchTo().alert();
    assert.match(await alert.getText(), /未保存的修改/);
    await (accept ? alert.accept() : alert.dismiss());
    await driver.sleep(300);
    assert.ok((await driver.getCurrentUrl()).endsWith(accept ? "#/accounts/ok-1/config" : "#/accounts/ok-1/schedules"));
  }
  assert.deepStrictEqual((await call("GET", "api/accounts/ok-1/schedules")).schedules[2].times, ["07:30"]);
  step("调度：添加规则、预览接下来的运行时间、保存后立即生效；标签折行时输入框仍对齐");

  await h.go("#/accounts/ok-1/schedules");
  // 分段阅读卡片沿用 .goal-card 的样式，每日目标卡片要排除它
  await h.waitText(".goal-card:not(.split-card)", "每日目标");
  const goalCard = await driver.findElement(By.css(".goal-card:not(.split-card)"));
  await h.type(await goalCard.findElement(By.css("input[type=number]")), "45");
  await h.click(await goalCard.findElement(By.css("input[role=switch]")));
  await h.clickButton("保存目标", goalCard);
  await h.waitText(".notice", "每日目标已保存");
  assert.deepStrictEqual((await call("GET", "api/accounts/ok-1/goal")).goal, { enabled: true, minutes: 45, checkAt: "22:00" });
  await h.waitText(".goal-card:not(.split-card)", "今天已读");
  await h.shot("10b-goal");
  await h.go("#/settings/reading");
  await h.waitText(".account-card", "/45 分钟，22:00 检查");
  step("每日目标：在调度页设置目标与检查时间，自动阅读页的账号卡片显示今天的进度与检查时间");

  await h.go("#/accounts/ok-1/schedules");
  await h.waitText(".split-card", "分段阅读");
  const splitCard = await driver.findElement(By.css(".split-card"));
  const [splitMinutes, splitMaxMinutes, minSegment, maxSegment] = await splitCard.findElements(By.css("input[type=number]"));
  await h.type(splitMinutes, "50");
  await h.type(splitMaxMinutes, "50");
  await h.type(minSegment, "20");
  await h.type(maxSegment, "20");
  // 每段固定 20 分钟、每天 50 分钟：提前说明最后一段更短
  await h.waitText(".split-card", "最后一段只读 10 分钟");
  await h.click(await splitCard.findElement(By.css("input[role=switch]")));
  await h.clickButton("保存分段阅读", splitCard);
  await h.waitText(".notice", "分段阅读已保存");
  assert.deepStrictEqual((await call("GET", "api/accounts/ok-1/split")).split, {
    enabled: true,
    minutes: 50,
    from: "07:00",
    to: "23:00",
    minSegment: 20,
    maxSegment: 20,
  });
  await h.waitText(".split-card", "今天已读");
  await h.shot("10c-split");
  // 清除设置，免得排出的段在后面的步骤中运行
  await h.clickButton("清除", splitCard);
  await h.waitText(".notice", "已清除分段阅读设置");
  assert.strictEqual((await call("GET", "api/accounts/ok-1/split")).split, null);
  step("分段阅读：在调度页填写并保存，固定段长时提示最后一段更短，可以清除");

  await h.go("#/accounts/ok-1/config");
  await h.waitText(".config-form", "继承：15");
  const loginTimeout = await h.field("等待扫码时长（分钟）");
  // 阅读时长在调度页按次填写，运行配置里不再有这一项
  assert.strictEqual((await driver.findElements(By.xpath("//*[contains(text(), '阅读时长（分钟）')]"))).length, 0);
  await h.click(await loginTimeout.findElement(By.css(".override-toggle input")));
  const loginTimeoutInput = await loginTimeout.findElement(By.css("input[type=number]"));
  await h.type(loginTimeoutInput, "30");
  // 尚未保存时其他账号的运行状态变化会刷新账号列表，不应清掉正在编辑的输入
  await call("POST", "api/accounts/slow-1/runs", {});
  await driver.sleep(1000);
  await call("POST", "api/accounts/slow-1/stop");
  await driver.sleep(1000);
  assert.strictEqual(await loginTimeoutInput.getAttribute("value"), "30", "账号列表刷新后应保留未保存的输入");
  await h.clickButton("保存配置");
  await h.waitText(".notice", "运行配置已保存");
  assert.strictEqual((await call("GET", "api/accounts/ok-1")).account.overrides.loginTimeout, 30);
  await h.clickButton("发送测试通知");
  await h.waitText(".test-notification", "没有配置任何通知渠道");
  await h.shot("11-config");
  step("配置：没有阅读时长；单独设置等待扫码时长，其他账号运行时未保存的输入不丢失；保存后发送测试通知显示结果");

  // 手工输入不完整的百分号编码时显示“页面不存在”，不是空白页
  await h.open(base, "#%");
  await h.waitText("main", "页面不存在");
  step("地址中含有不完整的百分号编码时显示“页面不存在”");

  await h.go("#/settings/general");
  const concurrency = await h.waitText(".settings-grid label", "同时运行的账号数");
  await h.type(await concurrency.findElement(By.css("input")), "2");
  assert.strictEqual((await driver.findElements(By.css(".callout"))).length, 0, "未填写 noVNC 地址时不显示安全提示");
  const vnc = await h.waitText(".settings-grid label", "noVNC 地址");
  await h.type(await vnc.findElement(By.css("input")), "http://192.168.1.10:7900/?autoconnect=1&view_only=1");
  const callout = await h.waitText(".callout", "SE_VNC_PASSWORD");
  await h.waitText(".callout", "SE_VNC_VIEW_ONLY=1");
  await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' })", callout);
  await h.shot("12a-settings-vnc");
  await h.clickButton("保存");
  await h.waitText(".notice", "面板设置已保存");
  const saved = (await call("GET", "api/settings")).settings;
  assert.deepStrictEqual([saved.maxConcurrentRuns, saved.vncUrl], [2, "http://192.168.1.10:7900/?autoconnect=1&view_only=1"]);
  const globalLoginTimeout = await h.field("等待扫码时长（分钟）");
  await h.type(await globalLoginTimeout.findElement(By.css("input")), "68");
  await h.openGroup("Bark 推送");
  const bark = await h.field("Bark Key");
  await h.type(await bark.findElement(By.css("input")), "ui-secret-key");
  await h.clickButton("保存配置");
  await h.waitText(".notice", "全局默认配置已保存");
  const settings = await call("GET", "api/settings");
  assert.deepStrictEqual([settings.defaults.loginTimeout, settings.defaults.barkKey], [68, "••••••"]);
  await h.waitText(".config-form", "已设置，留空不修改", 5000).catch(async () => {
    const placeholder = await (await h.field("Bark Key")).findElement(By.css("input")).getAttribute("placeholder");
    assert.strictEqual(placeholder, "已设置，留空不修改");
  });
  await h.go("#/settings/security");
  const passwordForm = await h.waitText("form.narrow", "当前密码");
  const inputs = await passwordForm.findElements(By.css("input"));
  await inputs[0].sendKeys(panel.generatedPassword);
  await inputs[1].sendKeys(NEW_PASSWORD);
  await inputs[2].sendKeys(NEW_PASSWORD);
  await h.clickButton("修改密码");
  await h.waitText(".notice", "密码已修改");
  // 修改密码后其他会话（包括本脚本调用接口的会话）失效，新密码可以登录
  await call("POST", "api/auth/login", { password: NEW_PASSWORD });
  assert.ok(Array.isArray((await call("GET", "api/accounts")).accounts), "新密码应能登录");
  await h.shot("12-settings");
  step("设置：保存面板设置（填写 noVNC 地址时显示安全提示）与全局默认配置（密钥只显示已设置）；修改面板密码");

  await h.go("#/settings/reading");
  const vncLink = await h.waitFor(".selenium-card .vnc-link");
  assert.deepStrictEqual(
    await Promise.all(["href", "target", "rel"].map((name) => vncLink.getAttribute(name))),
    ["http://192.168.1.10:7900/?autoconnect=1&view_only=1", "_blank", "noopener noreferrer"]
  );
  // 同时运行的账号数为 2，3 个账号都使用这个只有 1 个会话的 Selenium
  await h.waitText(".selenium-card .alert-warn", "只有 1 个会话");
  await h.shot("12b-overview-vnc");
  step("自动阅读：设置 noVNC 地址后显示在新窗口打开的链接；同时运行的账号数超过 Selenium 会话数时提示");

  await h.go("#/accounts/new");
  const form = await h.waitFor("article.narrow form");
  const [idInput, nameInput] = await form.findElements(By.css("input"));
  await idInput.sendKeys("new-1");
  await nameInput.sendKeys("新账号");
  await h.shot("13-new-account");
  await h.clickButton("创建");
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/accounts/new-1/live"), 10000, "创建后应进入账号页面");
  await h.waitText(".notice", "账号已创建");
  await h.go("#/accounts/new-1/config");
  await h.clickButton("删除账号");
  await driver.wait(until.alertIsPresent(), 5000);
  await (await driver.switchTo().alert()).accept();
  await driver.wait(async () => (await driver.getCurrentUrl()).endsWith("#/settings/reading"), 10000, "删除后应回到自动阅读");
  assert.ok(!(await call("GET", "api/accounts")).accounts.some((account) => account.id === "new-1"));
  step("新建账号后进入账号页面；删除账号前确认，删除后回到自动阅读");

  // 浏览器资料：显示占用，确认后重置
  const profileDir = path.join(dataDir, "accounts", "ok-1", "profile", "Default");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, "Cache"), Buffer.alloc(3 * 1024 * 1024));
  await h.go("#/accounts/ok-1/config");
  await h.waitText("main", "当前占用 3.0 MB");
  await h.clickButton("重置浏览器资料");
  await driver.wait(until.alertIsPresent(), 5000);
  await (await driver.switchTo().alert()).accept();
  await h.waitText(".notice", "浏览器资料已重置");
  await h.waitText("main", "还没有浏览器资料");
  assert.ok(!fs.existsSync(path.dirname(profileDir)), "重置后应删除资料目录");
  step("浏览器资料：配置页显示占用，确认后重置并删除资料目录");

  // 断线重连：服务端断开所有连接后，页面提示并自动重连，之后的运行状态照常推送
  await h.go("#/accounts/slow-1/live");
  await h.waitFor(".run-buttons button");
  panel.server.closeAllConnections();
  await h.waitText(".connection", "实时连接已断开");
  await driver.wait(async () => (await driver.findElements(By.css(".connection"))).length === 0, 15000, "应自动重新连接");
  await call("POST", "api/accounts/slow-1/runs", {});
  await h.waitText(".live-status", "阅读中");
  await h.waitText(".live-status .vnc-link", "查看浏览器画面");
  await h.clickButton("停止");
  await h.waitText(".live-status", "已停止");
  step("实时推送断开后提示并自动重连，重连后继续收到运行状态");

  // 断线期间结束的运行：重连后的完整状态中已没有它，实时页面应取回结果与日志，而不是显示“当前没有运行”。
  // 用本次打开页面后没有运行过的账号，避免看到的是之前结束的运行
  await call("POST", "api/accounts", { id: "slow-2", name: "断线测试" });
  await h.go("#/accounts/slow-2/live");
  await driver.navigate().refresh();
  await h.waitFor(".run-buttons button");
  await h.clickButton("立即运行");
  await h.waitText(".live-status", "阅读中");
  panel.server.closeAllConnections();
  await h.waitText(".connection", "实时连接已断开");
  // 刚断开的连接可能仍在接口客户端的连接池中，失败时重试一次
  await call("POST", "api/accounts/slow-2/stop").catch(() => call("POST", "api/accounts/slow-2/stop"));
  await driver.wait(async () => (await driver.findElements(By.css(".connection"))).length === 0, 15000, "应自动重新连接");
  await h.waitText(".live-status", "已停止");
  await h.waitText("pre.log", "运行结束：已停止");
  step("断线期间结束的运行：重连后实时页面显示它的结果与完整日志");

  const errors = (await h.consoleErrors()).filter((line) => !/api\/events .*net::ERR/.test(line));
  assert.deepStrictEqual(errors, [], `浏览器控制台不应有错误或警告：\n${errors.join("\n")}`);
  step("浏览器控制台没有错误与警告（包括 CSP 拦截）");

  await logout(h);
  await h.waitFor("#login-form");
  step("退出后回到登录页");
}

// ---------- 手机 ----------

async function mobile(env, h, driver, results) {
  const { base } = env;
  await login(h, base, NEW_PASSWORD);
  await h.go("#/settings/reading");
  await h.clickButton("仅登录", await h.card("扫码测试"));
  await h.waitFor(".scan-card img.qr");
  const pages = [
    ["m00-journal", "#/", ".journal-card"],
    ["m01-overview", "#/settings/reading", ".selenium-card .badge"],
    ["m02-live-scan", "#/accounts/qr-1/live", ".live .qr-login img.qr"],
    ["m03-history", "#/accounts/ok-1/history", "table.history tbody tr"],
    ["m04-calendar", "#/accounts/ok-1/calendar", ".calendar .day"],
    ["m05-schedules", "#/accounts/ok-1/schedules", ".schedule-rule"],
    ["m06-config", "#/accounts/ok-1/config", ".config-form"],
    ["m07-settings", "#/settings/general", ".settings-grid"],
    ["m08-stats", "#/stats/ok-1", ".heatmap rect"],
    ["m09-notes", "#/library", ".book-list .book-item .cover"],
    ["m10-notes-book", "#/library/100001", ".chapter-chips .chapter-item"],
  ];
  // 手机：搜索后点封面网格中的书，清空搜索并打开这本书，书单隐藏
  const mobileLibrary = async () => {
    await h.go("#/library");
    await h.type(await h.waitFor("input[aria-label='搜索笔记']"), "第二本");
    await h.waitText(".notes-search", "包含“第二本”的笔记");
    await h.click(await h.waitText(".book-list .book-item", "第二本书"));
    await h.waitText(".notes-book-head", "第二本书");
    assert.strictEqual(await (await driver.findElement(By.css(".library-books"))).isDisplayed(), false, "手机上打开书后隐藏书单");
    await h.click(await h.waitText(".back-link", "书库"));
    await h.waitFor(".book-list .book-item .cover");
    assert.strictEqual(await (await h.waitFor("input[aria-label='搜索笔记']")).getAttribute("value"), "");
  };
  for (const [name, hash, css] of pages) {
    await h.go(hash);
    await h.waitFor(css);
    await driver.executeScript("window.scrollTo(0, 0)");
    await driver.sleep(300);
    await h.noHorizontalScroll(name);
    if (name === "m03-history") {
      // 手机宽度下历史表格改为卡片：不显示表头，单元格前显示列名
      const display = await driver.executeScript("return getComputedStyle(document.querySelector('table.history thead')).display");
      assert.strictEqual(display, "none");
      const label = await driver.executeScript(
        "return getComputedStyle(document.querySelector('table.history td[data-label]'), '::before').content"
      );
      assert.strictEqual(label, '"开始时间"');
    }
    await h.shot(name);
    if (name === "m08-stats") {
      // 手机宽度下热力图只显示最近半年，在卡片内横向滚动
      assert.strictEqual((await driver.findElements(By.css(".heatmap rect"))).length, 182);
      await driver.executeScript("document.documentElement.dataset.theme = 'dark'");
      await h.noHorizontalScroll("m08-stats-dark");
      await h.shot("m08-stats-dark");
      await driver.executeScript("delete document.documentElement.dataset.theme");
    }
  }
  await mobileLibrary();
  await h.go("#/accounts/qr-1/live");
  await h.clickButton("停止");
  await h.waitText(".live-status", "已停止");
  const errors = await h.consoleErrors();
  assert.deepStrictEqual(errors, [], `浏览器控制台不应有错误或警告：\n${errors.join("\n")}`);
  results.push("手机");
  console.log("✅ 手机宽度（390px）：读书日记、自动阅读、实时、历史、日历、调度、配置、设置、报告、书库（封面网格与一本书）都没有横向滚动，控制台没有错误；书库中搜索后点书打开这本书并清空搜索");
}

// ---------- passkey ----------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// 单独启动一个外网地址为 http://localhost:<端口>/ 的面板，用浏览器的虚拟认证器（支持可发现凭据与用户验证）
// 走一遍：添加、改名、退出后用 passkey 登录、关闭再打开密码登录、二次验证后删除；从 IP 地址打开时登录页说明去哪里用 passkey
async function passkeys(h, driver, results) {
  const step = (name) => {
    results.push(name);
    console.log(`✅ ${name}`);
  };
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-smoke-passkey-"));
  const password = "passkey-ui-123";
  const panel = await startPanel({
    port,
    host: "0.0.0.0",
    basePath: "/",
    trustProxy: false,
    publicUrl: `http://localhost:${port}/`,
    password,
    dataDir,
    seleniumUrl: "",
    runner: { workerPath: STUB_WORKER, killTimeoutMs: 500 },
    // 二次验证的有效期缩短为 3 秒，便于触发验证对话框
    limits: { reauthWindowMs: 3000 },
  });
  try {
    const authenticator = new VirtualAuthenticatorOptions();
    authenticator.setProtocol(Protocol.CTAP2);
    authenticator.setTransport(Transport.INTERNAL);
    authenticator.setHasResidentKey(true);
    authenticator.setHasUserVerification(true);
    authenticator.setIsUserVerified(true);
    await driver.addVirtualAuthenticator(authenticator);
    const base = `http://localhost:${port}/`;

    await h.open(`http://127.0.0.1:${port}/`, "login");
    await h.waitText("#passkey-hint", `passkey 只能在 http://localhost:${port} 上使用`);
    assert.strictEqual(await (await h.waitFor("#passkey-login")).isDisplayed(), false, "从 IP 地址打开时不显示 passkey 按钮");
    await h.open(base, "login");
    await driver.wait(async () => (await h.waitFor("#passkey-login")).isDisplayed(), 10000, "应显示 passkey 登录按钮");
    await h.shot("01-login");
    step("passkey 登录页：从面板的外网地址打开时显示 passkey 按钮；从其他地址打开时说明去哪里使用");

    await (await h.waitFor("#password")).sendKeys(password, Key.ENTER);
    await h.waitText("main", "还没有账号");
    await h.go("#/settings/security");
    await h.waitText("main", "还没有添加 passkey");
    const nameInput = await h.waitFor("input[placeholder='例如：我的 iPhone']");
    await nameInput.sendKeys("虚拟认证器");
    // 等登录时的验证过期，添加时弹出验证对话框：先输错密码，再用正确的密码验证
    await driver.sleep(3500);
    await h.clickButton("添加 passkey");
    const passwordDialog = await h.waitFor("dialog.reauth-dialog[open]");
    const reauthInput = await h.waitFor("dialog.reauth-dialog input[type=password]");
    await reauthInput.sendKeys("wrong-password");
    await h.clickButton("用密码验证", passwordDialog);
    await h.waitText("dialog.reauth-dialog .error-text", "密码不正确");
    await h.type(reauthInput, password);
    await h.clickButton("用密码验证", passwordDialog);
    await h.waitText(".notice", "passkey 已添加");
    await h.waitText(".passkey-table", "虚拟认证器");
    await h.waitText(".passkey-table", "从未使用");
    await h.clickButton("改名");
    const renameInput = await h.waitFor(".passkey-table .inline-form input");
    await h.type(renameInput, "UI 测试设备");
    await h.clickButton("保存", await h.waitFor(".passkey-table"));
    await h.waitText(".passkey-table", "UI 测试设备");
    await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' })", await h.waitFor(".passkey-table"));
    await h.shot("02-settings");
    step("passkey 设置：填写名称后添加（超过有效期时先用密码二次验证），列表显示名称与时间，可以改名");

    await logout(h);
    await h.waitFor("#passkey-button");
    await driver.wait(async () => (await h.waitFor("#passkey-login")).isDisplayed(), 10000);
    await h.click(await h.waitFor("#passkey-button"));
    await h.waitText("main", "还没有账号");
    const session = await driver.executeScript(
      "return fetch('api/auth/session', { credentials: 'same-origin' }).then((res) => res.json())"
    );
    assert.strictEqual(session.method, "passkey");
    step("passkey 登录：退出后在登录页用 passkey 登录");

    // 关闭密码登录：确认后果后只能用 passkey 验证；之后登录页只剩 passkey
    const passwordSwitch = () => driver.findElement(By.xpath("//label[contains(., '允许用面板密码登录')]/input"));
    await h.go("#/settings/security");
    await h.waitText(".passkey-table", "UI 测试设备");
    await driver.sleep(3500);
    await h.click(await passwordSwitch());
    await driver.wait(until.alertIsPresent(), 5000);
    const warning = await driver.switchTo().alert();
    assert.match(await warning.getText(), /PANEL_FORCE_PASSWORD_LOGIN/);
    await warning.accept();
    const passkeyOnlyDialog = await h.waitFor("dialog.reauth-dialog[open]");
    await h.waitText("dialog.reauth-dialog", "关闭密码登录前需要用 passkey 验证一次");
    assert.strictEqual((await passkeyOnlyDialog.findElements(By.css("input[type=password]"))).length, 0, "只能用 passkey 验证");
    await h.shot("04-reauth-passkey");
    await h.clickButton("使用 passkey 验证", passkeyOnlyDialog);
    await h.waitText(".notice", "已关闭密码登录");
    assert.strictEqual(await (await passwordSwitch()).isSelected(), false);
    await h.waitText("main", "密码登录已关闭，打开后才能修改密码");
    await logout(h);
    await driver.wait(async () => (await h.waitFor("#passkey-login")).isDisplayed(), 10000, "应显示 passkey 登录按钮");
    assert.strictEqual(await (await h.waitFor("#login-form")).isDisplayed(), false, "密码登录关闭后不显示密码表单");
    await h.shot("05-login-passkey-only");
    await h.click(await h.waitFor("#passkey-button"));
    await h.waitText("main", "还没有账号");
    step("关闭密码登录：确认后用 passkey 验证，登录页只剩 passkey，修改密码隐藏");

    // 打开密码登录：密码登录关闭期间只能用 passkey 验证
    await h.go("#/settings/security");
    await h.waitText(".passkey-table", "UI 测试设备");
    await driver.sleep(3500);
    await h.click(await passwordSwitch());
    const reopenDialog = await h.waitFor("dialog.reauth-dialog[open]");
    assert.strictEqual((await reopenDialog.findElements(By.css("input[type=password]"))).length, 0, "密码登录关闭时不能用密码验证");
    await h.clickButton("使用 passkey 验证", reopenDialog);
    await h.waitText(".notice", "已打开密码登录");
    assert.strictEqual(await (await passwordSwitch()).isSelected(), true);
    // 这个面板的密码来自 PANEL_PASSWORD，“面板密码”一节恢复为对应的说明
    await h.waitText("main", "面板密码由环境变量 PANEL_PASSWORD 设置");
    step("打开密码登录：用 passkey 验证后恢复，“面板密码”一节恢复原样");

    await h.go("#/settings/security");
    await h.waitText(".passkey-table", "UI 测试设备");
    // 等二次验证过期，删除时弹出验证对话框，用 passkey 验证后完成删除
    await driver.sleep(3500);
    await h.clickButton("删除", await h.waitFor(".passkey-table"));
    await driver.wait(until.alertIsPresent(), 5000);
    await (await driver.switchTo().alert()).accept();
    const dialog = await h.waitFor("dialog.reauth-dialog[open]");
    await h.waitText("dialog.reauth-dialog", "确认身份");
    await h.shot("03-reauth");
    await h.clickButton("使用 passkey 验证", dialog);
    await h.waitText(".notice", "passkey 已删除");
    await h.waitText("main", "还没有添加 passkey");
    assert.strictEqual((await driver.findElements(By.css("dialog.reauth-dialog[open]"))).length, 0, "验证后对话框关闭");
    step("二次验证：超过有效期后删除 passkey 时弹出验证对话框，用 passkey 验证后完成删除");

    // 备份与迁移：导出同样要求二次验证，对话框在这个分组中也能弹出
    await h.go("#/settings/backup");
    await h.waitText("main h2", "备份与迁移");
    await driver.sleep(3500);
    await h.clickButton("导出备份");
    const backupDialog = await h.waitFor("dialog.reauth-dialog[open]");
    await h.type(await h.waitFor("dialog.reauth-dialog input[type=password]"), password);
    await h.clickButton("用密码验证", backupDialog);
    await h.waitText(".notice", "已导出");
    step("二次验证：在“备份与迁移”中超过有效期后导出备份，弹出验证对话框，验证后完成导出");

    // 需要二次验证时接口返回 403（添加、删除 passkey、切换密码登录与导出备份）、验证密码错误时返回 400，浏览器会记请求失败；只允许这两种
    const errors = (await h.consoleErrors()).filter(
      (line) => !/api\/(auth\/(passkeys|password-login)|backup\/export)\S* .*403/.test(line) && !/api\/auth\/reauth .*400/.test(line)
    );
    assert.deepStrictEqual(errors, [], `浏览器控制台不应有错误或警告：\n${errors.join("\n")}`);
  } finally {
    await panel.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  const env = await startSeededPanel();
  const results = [];
  let driver = null;
  try {
    // 桌面与手机依次进行，同一时间只占用一个浏览器会话（Selenium 默认只有 1 个会话）
    for (const [run, options, prefix] of [
      [desktop, {}, "d"],
      [mobile, { mobile: true }, ""],
    ]) {
      driver = await createDriver(options);
      await run(env, helpers(driver, prefix), driver, results);
      await driver.quit();
      driver = null;
    }
    if (["127.0.0.1", "localhost"].includes(BROWSER_HOST)) {
      driver = await createDriver();
      await passkeys(helpers(driver, "p"), driver, results);
      await driver.quit();
      driver = null;
    } else {
      console.log("⏭️ 跳过 passkey：浏览器不在本机，无法用 http://localhost 访问面板");
    }
    console.log(`\n页面 smoke 全部通过（${results.length} 项）。截图：${SHOTS}`);
  } finally {
    if (driver) {
      await driver.quit().catch(() => {});
    }
    await env.panel.close();
    await env.selenium.stop();
    await env.official.close();
    fs.rmSync(env.dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`页面 smoke 失败: ${error.message}`);
  console.error(`截图：${SHOTS}`);
  process.exit(1);
});
