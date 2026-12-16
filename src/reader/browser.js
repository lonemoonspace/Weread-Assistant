const { Builder, Browser } = require("selenium-webdriver");
const chrome = require("selenium-webdriver/chrome");
const {
  CONNECTION_ERRORS,
  checkSelenium,
  describeSeleniumStatus,
  displaySeleniumUrl,
  normalizeSeleniumUrl,
} = require("../shared/selenium");
const { browserPath, checkLocalBrowser, chromedriverPath, majorVersion } = require("../shared/local-browser");
const { DISK_CACHE_BYTES, pinnedBrowserMajor, prepareProfile, resetProfile, restoreProfile } = require("./profile");

// chromedriver 开始监听端口的时限。selenium-webdriver 默认 30 秒，这里写明：树莓派负载高时启动较慢
const LOCAL_DRIVER_START_TIMEOUT_MS = 30000;

// 面板下发的内置浏览器状态：只接受就绪的结果，其余情况由子进程自己检查
function usableBrowserStatus(status) {
  return status && status.ready === true && typeof status.message === "string" && status.message ? status : null;
}

// 把 Selenium 的状态与会话数写入运行日志，连接浏览器前与出错时各查询一次；使用内置浏览器时记录其版本。
// browserStatus：面板已经检查过的内置浏览器状态（浏览器文件没有变化时有效），有值时不再执行 --version
async function logSeleniumStatus(seleniumUrl, browserStatus = null) {
  if (!seleniumUrl) {
    const status = usableBrowserStatus(browserStatus) || (await checkLocalBrowser());
    const text = `内置浏览器：${status.ready ? status.message : status.error}`;
    if (status.ready) {
      console.info(text);
    } else {
      console.warn(text);
    }
    return status;
  }
  const status = await checkSelenium(seleniumUrl);
  const text = `Selenium 状态（${displaySeleniumUrl(normalizeSeleniumUrl(seleniumUrl))}）：${describeSeleniumStatus(status)}`;
  if (status.state === "ready") {
    console.info(text);
  } else {
    console.warn(text);
  }
  return status;
}

async function collectDiagnostics(config, reason, { browserStatus = null } = {}) {
  try {
    console.warn("开始收集诊断信息，原因：", reason?.toString()?.slice(0, 180) || "未知");
    await logSeleniumStatus(config.seleniumUrl, browserStatus);
  } catch (_) {
    // 忽略诊断过程错误
  }
}

// 浏览器标识：UA 与 Client Hints（Sec-CH-UA、navigator.userAgentData）都报告同一个主版本，品牌与有界面的 Chromium 相同
// （无界面模式默认带 HeadlessChrome）。Chrome 精简后的 UA 在 Linux 上不区分架构，arm64 上也是 "X11; Linux x86_64"
function userAgentOf(major) {
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function userAgentOverride(major) {
  return {
    userAgent: userAgentOf(major),
    userAgentMetadata: {
      brands: [
        { brand: "Chromium", version: String(major) },
        { brand: "Not.A/Brand", version: "24" },
      ],
      fullVersionList: [
        { brand: "Chromium", version: `${major}.0.0.0` },
        { brand: "Not.A/Brand", version: "24.0.0.0" },
      ],
      platform: "Linux",
      platformVersion: "",
      architecture: "x86",
      model: "",
      mobile: false,
      bitness: "64",
    },
  };
}

// 在本机启动 chromedriver 并以无界面模式运行 Chromium；关闭浏览器时一并结束 chromedriver。
// status 为连接前 checkLocalBrowser 的结果：找不到、无法运行或版本不一致时直接报错，不启动。
// profileDataDir 不为空时使用该账号数据目录下的浏览器资料目录（见 profile.js）：用它启动失败时重置后再试一次。
// accountDataDir 不为空时浏览器标识的版本按账号固定（见 profile.js 的 pinnedBrowserMajor）
async function createLocalDriver(capabilities, makeOptions, status, profileDataDir, accountDataDir = "") {
  if (!status.ready) {
    throw new Error(
      `内置浏览器不可用：${status.error}。请使用 Docker 镜像部署；不使用镜像时安装 Chromium 与同一版本的 chromedriver，或在设置中填写 Selenium 地址`
    );
  }
  const major = majorVersion(status.message);
  // 在 prepareProfile 之前读取：资料目录中记录的还是上次运行的浏览器版本
  const uaMajor = (accountDataDir && pinnedBrowserMajor(accountDataDir, major)) || major;
  const localOptions = (profile) => {
    const options = makeOptions();
    options.setChromeBinaryPath(browserPath());
    options.addArguments("--headless=new");
    // 无界面模式的 UA 带有 HeadlessChrome，改为与有界面时相同；Client Hints 在启动后用 CDP 设置（pinUserAgent）
    if (uaMajor) {
      options.addArguments(`--user-agent=${userAgentOf(uaMajor)}`);
    }
    if (profile) {
      options.addArguments(`--user-data-dir=${profile}`, `--disk-cache-size=${DISK_CACHE_BYTES}`);
    }
    return options;
  };
  const profile = profileDataDir ? prepareProfile(profileDataDir, major) : "";
  try {
    const driver = await startLocalDriver(capabilities, localOptions(profile));
    driver.usesProfile = Boolean(profile);
    await pinUserAgent(driver, uaMajor);
    return driver;
  } catch (e) {
    // chromedriver 本身没能启动与资料目录无关，不重置
    if (!profile || e.beforeBrowser) {
      throw e;
    }
    console.warn("用浏览器资料目录启动失败，重置后再试一次:", e.message);
    resetProfile(profile, "用它启动浏览器失败");
    try {
      const driver = await startLocalDriver(capabilities, localOptions(profile));
      driver.usesProfile = true;
      await pinUserAgent(driver, uaMajor);
      return driver;
    } catch (retryError) {
      // 换成空的资料目录也启动不了：问题不在资料目录，换回原来的，保留登录状态
      restoreProfile(profile);
      throw retryError;
    }
  }
}

// --user-agent 只改 UA，Sec-CH-UA 与 navigator.userAgentData 仍是真实版本并带 HeadlessChrome：用 CDP 一并改写。
// 只作用于当前标签页（阅读流程只用一个）。失败时只记录，不影响阅读
async function pinUserAgent(driver, major) {
  if (!major) {
    return;
  }
  try {
    await driver.sendDevToolsCommand("Emulation.setUserAgentOverride", userAgentOverride(major));
  } catch (e) {
    console.warn("设置浏览器标识（Client Hints）失败:", e.message);
  }
}

async function startLocalDriver(capabilities, options) {
  const driverPath = chromedriverPath();
  const service = new chrome.ServiceBuilder(driverPath).build();
  let serverUrl;
  try {
    serverUrl = await service.start(LOCAL_DRIVER_START_TIMEOUT_MS);
  } catch (e) {
    await service.kill();
    const error = new Error(`无法启动 chromedriver（${driverPath}）：${e.message}`, { cause: e });
    error.beforeBrowser = true;
    throw error;
  }
  console.info("chromedriver: ", serverUrl);
  let driver;
  try {
    driver = await new Builder().usingServer(serverUrl).withCapabilities(capabilities).setChromeOptions(options).build();
  } catch (e) {
    await service.kill();
    throw e;
  }
  const quit = driver.quit.bind(driver);
  driver.quit = () => quit().finally(() => service.kill());
  return driver;
}

async function connectRemoteDriver(config, capabilities, options) {
  const remoteBrowserUrl = normalizeSeleniumUrl(config.seleniumUrl);
  const shownUrl = displaySeleniumUrl(remoteBrowserUrl);
  console.info("SELENIUM_URL: ", shownUrl);
  try {
    return await new Builder()
      .usingServer(remoteBrowserUrl)
      .forBrowser(Browser.CHROME)
      .withCapabilities(capabilities)
      .setChromeOptions(options)
      .build();
  } catch (e) {
    const code = e.code || String(e.message || "").split(" ")[0];
    if (CONNECTION_ERRORS[code]) {
      // 不附带原错误：其中的地址可能带有用户名与密码，打印错误时会一并输出
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`无法连接 Selenium（${shownUrl}）：${CONNECTION_ERRORS[code]}（${code}），请确认 Selenium 正在运行、地址正确`);
    }
    throw e;
  }
}

function baseOptions() {
  const options = new chrome.Options();
  options.addArguments("--no-sandbox");
  options.addArguments("--disable-gpu");
  options.addArguments("--disable-dev-shm-usage");
  options.addArguments("--disable-infobars");
  options.addArguments("--disable-extensions");
  options.addArguments("--disable-notifications");
  options.addArguments("--disable-popup-blocking");
  // 语言用中文，与普通用户的浏览器一致（默认是 en-US）。navigator.language 与 Accept-Language 取自
  // intl.accept_languages：无界面模式下 --lang 不改变它，这里同时用 --accept-lang 与首选项设置
  options.addArguments("--lang=zh-CN");
  options.addArguments("--accept-lang=zh-CN,zh");
  options.setUserPreferences({ intl: { accept_languages: "zh-CN,zh" } });
  return options;
}

// options.browserStatus：见 logSeleniumStatus。
// 返回的 driver 带 usesProfile：是否使用了按账号保留的浏览器资料目录（只有内置浏览器且开启 persistProfile 时）
async function createDriver(config, { browserStatus = null } = {}) {
  const capabilities = {
    browserName: Browser.CHROME,
    pageLoadStrategy: "eager",
  };

  // 连接前查询一次 Selenium 状态；地址中可能带有用户名与密码，日志中只显示去掉它们的地址
  const status = await logSeleniumStatus(config.seleniumUrl, browserStatus);
  // 连接远程 Selenium 时资料目录在那台机器上，面板管不到，仍然每次注入 cookies
  const driver = config.seleniumUrl
    ? await connectRemoteDriver(config, capabilities, baseOptions())
    : await createLocalDriver(capabilities, baseOptions, status, config.persistProfile ? config.dataDir : "", config.dataDir || "");

  // 连接后的设置失败时关闭浏览器，避免留下会话（内置浏览器时还有 chromedriver 与浏览器进程）
  try {
    // 全局超时配置，避免单次命令长时间挂起。
    // 隐式等待设为 0：元素不存在时立即返回，需要等待的地方使用显式等待
    await driver.manage().setTimeouts({
      implicit: 0,
      pageLoad: 60000,
      script: 30000,
    });

    console.info("Browser launched successfully.");

    // 随机窗口尺寸
    const randomWidth = Math.floor(Math.random() * 1000) + 800;
    const randomHeight = Math.floor(Math.random() * 800) + 700;
    await driver
      .manage()
      .window()
      .setRect({ width: randomWidth, height: randomHeight });
  } catch (e) {
    await driver.quit().catch(() => {});
    throw e;
  }

  return driver;
}

module.exports = {
  collectDiagnostics,
  createDriver,
  userAgentOf,
  userAgentOverride,
};
