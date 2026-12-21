const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { CONFIG_SCHEMA } = require("../config/schema");
const { createNotifier } = require("../notify");
const { writeFileAtomic } = require("../shared/files");
const { resolveAccountConfig } = require("./config");
const { PanelError } = require("./errors");
const { MAX_CATCHUPS_PER_DAY } = require("./goal");
const { dateInZone } = require("./dates");
const { CHECK_IN_MINUTES, todayStats } = require("./stats");
const { AUTO_TRIGGERS, RETRYABLE_ERROR_KINDS, RETRY_DELAYS_MS, retriesLeftFor, retryDelayMs } = require("./retry");
const { MAX_RUN_MINUTES, describeSchedule, drawMinutes, jitterOf, nextRuns } = require("./schedules");
const { minuteOf, planSegments } = require("./split");

// 晚间提醒时间的格式，与配置项保存时的校验同一个正则
const WARN_AT_PATTERN = CONFIG_SCHEMA.find((field) => field.key === "checkinWarningAt").pattern;

/**
 * 计划器：调度器到点触发之外的自动运行都在这里安排。
 *
 * - 失败重试：自动触发的运行因出错、超时或子进程异常退出而失败时，按 5、15、30 分钟的间隔重试，只读剩余的分钟（retry.js）
 * - 调度随机延后：规则带 jitterMinutes 时，到点后随机延后 0 到该值分钟再加入队列
 * - 每日目标：每天到账号的 goal.checkAt，当天分钟数不够时补跑差额（不跨过零点，每天最多 3 次）
 * - 扫码后补读：自动运行因扫码超时失败后，当天先不补跑；之后同一天里任何一次运行成功（说明已重新登录）就解除，
 *   成功的是「仅登录」时接着补读：已过目标检查时间的按每日目标补差额，否则补读失败那次剩下的分钟
 * - 分段阅读：账号设了 split 时，每天第一次检查时在时段内随机排几段阅读，到点加入队列（trigger 为 split，失败照常重试）；
 *   当天读满今天的目标（split.minutes，有 maxMinutes 时每天在两者之间随机定）后取消剩下的段，与调度规则同时使用时两者叠加
 * - 晚间断签预警：到账号配置的 checkinWarningAt，今天还没打卡、也没有正在进行或今天还会进行的运行时，经通知渠道提醒一次
 * - 启动时恢复：面板启动 startupDelayMs 后，恢复上次停止时被中断的自动运行、补触发停机期间错过的调度、执行过期的待办，
 *   都只处理宽限时间（面板设置 catchupGraceMinutes）以内的
 *
 * 待办、每天补跑的次数与当天是否已发过断签预警保存在 data/planner.json（0600，原子写入），面板重启后不丢；文件丢失或损坏时当作没有待办。
 * 时钟与定时器经 clock 注入，测试可以直接调用 tick() 与 recover()。
 */

const STATE_VERSION = 1;
const STARTUP_DELAY_MS = 2 * 60000;
const TICK_MS = 60000;
// 补跑最晚读到当天的 23:57
const DAY_END_TIME = "23:57";
// 待办到期时账号正在运行或排队：每隔这么久再试一次，从原定时间起最多顺延 BUSY_GIVE_UP_MS，之后放弃并记录日志
const BUSY_POSTPONE_MS = 5 * 60000;
const BUSY_GIVE_UP_MS = 2 * 60 * 60000;

const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (timer) => clearInterval(timer),
};

const zoneFormatters = new Map();

// 某个时刻在时区中的墙上时间与 UTC 的差（毫秒）
function zoneOffsetMs(ts, timezone) {
  let formatter = zoneFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zoneFormatters.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ts)).map((part) => [part.type, Number(part.value)]));
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(ts / 1000) * 1000;
}

// 时区中某天某个时刻（HH:MM）对应的时间戳。夏令时跳过的时刻取跳过之后
function zonedTime(date, time, timezone) {
  const [y, m, d] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hour, minute);
  const guess = wall - zoneOffsetMs(wall, timezone);
  return wall - zoneOffsetMs(guess, timezone);
}

function emptyState() {
  return { version: STATE_VERSION, lastCheckAt: null, pending: [], catchups: {}, checkinWarned: {}, splits: {} };
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const PENDING_KINDS = ["retry", "schedule", "resume"];

function loadState(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") {
      console.warn(`无法读取 ${file}（${e.message}），当作没有待办`);
    }
    return emptyState();
  }
  if (!isPlainObject(raw)) {
    console.warn(`${file} 的内容不是对象，当作没有待办`);
    return emptyState();
  }
  const pending = Array.isArray(raw.pending)
    ? raw.pending.filter(
        (item) =>
          isPlainObject(item) &&
          PENDING_KINDS.includes(item.kind) &&
          typeof item.accountId === "string" &&
          // 到期时间无效的待办既不会到期也不会过期，还会让这个账号的每日目标检查一直等它：丢弃
          (item.kind === "resume" || (typeof item.dueAt === "string" && !Number.isNaN(Date.parse(item.dueAt))))
      )
    : [];
  const dropped = Array.isArray(raw.pending) ? raw.pending.length - pending.length : 0;
  if (dropped > 0) {
    console.warn(`${file} 中有 ${dropped} 个待办格式无效，已丢弃`);
  }
  return {
    version: STATE_VERSION,
    lastCheckAt: typeof raw.lastCheckAt === "string" && !Number.isNaN(Date.parse(raw.lastCheckAt)) ? raw.lastCheckAt : null,
    pending,
    catchups: isPlainObject(raw.catchups) ? raw.catchups : {},
    checkinWarned: isPlainObject(raw.checkinWarned) ? raw.checkinWarned : {},
    splits: storedSplitPlans(raw.splits, file),
  };
}

const SEGMENT_STATUSES = ["planned", "started", "skipped", "cancelled"];

// planner.json 中的分段计划（可能被手工改坏）：日期或段无效的整份丢弃，时间或分钟数无效的段丢弃
function storedSplitPlans(raw, file) {
  if (!isPlainObject(raw)) {
    return {};
  }
  const plans = {};
  let dropped = 0;
  for (const [accountId, plan] of Object.entries(raw)) {
    if (!isPlainObject(plan) || typeof plan.date !== "string" || !Array.isArray(plan.segments)) {
      dropped += 1;
      continue;
    }
    const segments = plan.segments.filter(
      (segment) =>
        isPlainObject(segment) &&
        typeof segment.at === "string" &&
        !Number.isNaN(Date.parse(segment.at)) &&
        typeof segment.time === "string" &&
        Number.isInteger(segment.minutes) &&
        segment.minutes > 0 &&
        SEGMENT_STATUSES.includes(segment.status)
    );
    dropped += plan.segments.length - segments.length;
    plans[accountId] = { ...plan, segments };
  }
  if (dropped > 0) {
    console.warn(`${file} 中有 ${dropped} 个分段计划或分段格式无效，已丢弃`);
  }
  return plans;
}

// 待办中的分钟数交给运行队列：null 与旧版本写入的 0 都表示按默认的分钟数（DEFAULT_RUN_MINUTES）
const minutesOption = (minutes) => (Number.isInteger(minutes) && minutes > 0 ? minutes : null);
// 待办中记下的随机范围（planner.json 可能被手工改坏），只用于写日志
const validRange = (range) =>
  isPlainObject(range) &&
  Number.isInteger(range.min) &&
  Number.isInteger(range.max) &&
  range.min >= 1 &&
  range.min < range.max &&
  range.max <= MAX_RUN_MINUTES
    ? { min: range.min, max: range.max }
    : null;

const minutesBetween = (from, to) => Math.max(0, Math.round((to - from) / 60000));
const formatTime = (ts) => new Date(ts).toISOString();

// 重试或恢复时补读的分钟数：开始过的运行为计划时长减去已读（可能为 0，即已经读满），
// 还没开始的（排队时被中断、启动前失败）为加入队列时定好的分钟数；旧版本留下的没有计划时长的记录为 null（按默认）
function remainingMinutes(run) {
  const planned = Number(run.plannedMinutes) || 0;
  if (!run.startedAt) {
    return planned > 0 ? planned : null;
  }
  return Math.max(0, planned - (Number(run.minutes) || 0));
}

// 面板代发失败通知：子进程崩溃或超时被结束时自己来不及发
async function sendFailureNotice(config, body) {
  const notifier = createNotifier(config);
  notifier.event("failure", body);
  await notifier.flush();
}

// 晚间断签预警；url 为面板中账号页面的地址（配置了 PANEL_PUBLIC_URL 时）
async function sendCheckinWarning(config, body, url = "") {
  const notifier = createNotifier(config);
  notifier.event("checkinWarning", body, url ? { url, actions: [{ action: "view", label: "打开面板", url, clear: true }] } : {});
  await notifier.flush();
}

function createPlanner({
  dataDir,
  store,
  runner,
  interrupted = [],
  clock = systemClock,
  random = Math.random,
  startupDelayMs = STARTUP_DELAY_MS,
  tickMs = TICK_MS,
  retryDelaysMs = RETRY_DELAYS_MS,
  notify = sendFailureNotice,
  warn = sendCheckinWarning,
  publicUrl = "",
}) {
  const panelDataDir = path.resolve(dataDir);
  const file = path.join(panelDataDir, "planner.json");
  const state = loadState(file);
  const startedAt = clock.now();
  // 上次停止前最后一次检查的时间：启动后调度器照常触发并更新 lastCheckAt，计算停机期间错过的调度要用启动时的值
  const lastCheckAtBefore = state.lastCheckAt;
  // 启动恢复完成之前不执行待办：等网络与浏览器环境稳定，也避开连续重启
  let ready = false;
  let closing = false;
  let startupTimer = null;
  let tickTimer = null;

  function save() {
    try {
      writeFileAtomic(file, JSON.stringify(state, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error(`保存 ${file} 失败:`, e.message);
    }
  }

  const settings = () => store.get().settings;
  const graceMs = () => settings().catchupGraceMinutes * 60000;
  const todayOf = () => dateInZone(new Date(clock.now()), settings().timezone);
  const findAccount = (data, id) => data.accounts.find((account) => account.id === id) || null;

  function addPending(item) {
    state.pending.push({ id: crypto.randomBytes(4).toString("hex"), ...item });
    save();
  }

  function enqueue(accountId, options, label) {
    try {
      const run = runner.enqueue(accountId, { mode: "read", ...options });
      console.info(`${label}：账号 ${accountId}，运行 ${run.id}`);
      return run;
    } catch (e) {
      if (e instanceof PanelError) {
        console.info(`${label}跳过：账号 ${accountId}：${e.message}`);
        return null;
      }
      console.error(`${label}失败：账号 ${accountId}:`, e);
      return null;
    }
  }

  // ---------- 调度触发 ----------

  // 调度器到点后调用。规则带 jitterMinutes 时随机延后，等待中的项目写入 planner.json
  function fireSchedule(accountId, rule) {
    // 启动恢复完成之前不更新：此时面板若再次崩溃，下次启动仍要从上次停止前的检查时间算错过的调度
    if (ready) {
      state.lastCheckAt = formatTime(clock.now());
    }
    const label = `定时触发：账号 ${accountId}，规则 ${rule.id}（${describeSchedule(rule)}）`;
    const jitter = jitterOf(rule);
    const delay = jitter > 0 ? Math.floor(random() * (jitter + 1)) : 0;
    if (delay === 0) {
      save();
      try {
        const run = runner.enqueue(accountId, { mode: "read", trigger: "schedule", scheduleId: rule.id, ...drawMinutes(rule, random) });
        console.info(`${label}，运行 ${run.id}`);
      } catch (e) {
        if (e instanceof PanelError) {
          console.info(`定时触发跳过：账号 ${accountId}，规则 ${rule.id}（${describeSchedule(rule)}）：${e.message}`);
          return;
        }
        console.error(`定时触发失败：账号 ${accountId}，规则 ${rule.id}:`, e);
      }
      return;
    }
    const dueAt = clock.now() + delay * 60000;
    // 读多少分钟现在就定下来，记在待办中（规则之后被修改或删除也不影响这一次）
    addPending({ kind: "schedule", accountId, scheduleId: rule.id, dueAt: formatTime(dueAt), delayedMinutes: delay, ...drawMinutes(rule, random) });
    console.info(`${label}，随机延后 ${delay} 分钟，${formatTime(dueAt)} 加入队列`);
  }

  // ---------- 运行结束 ----------

  function failureNotice(run) {
    const retried = run.attempt > 1 ? `（已重试 ${run.attempt - 1} 次）` : "";
    return `运行失败：${run.error}${retried}`;
  }

  // 运行队列每次运行结束后调用
  // config 为这次运行实际使用的配置；retriesLeft 为启动时下发给子进程的剩余重试次数（还有时子进程出错不发通知）
  function handleFinished(run, { config = null, retriesLeft = 0 } = {}) {
    if (run.status === "success") {
      loginSucceeded(run);
    }
    if (run.mode !== "read") {
      return;
    }
    if (run.status === "interrupted") {
      // 面板停止时被中断的自动运行：记下来，下次启动时恢复。手动运行不恢复；恢复出来的运行再被中断时不再恢复，
      // 每次被中断的运行只恢复一次，连续重启不会一直接力下去
      if (!AUTO_TRIGGERS.includes(run.trigger) || run.trigger === "resume") {
        return;
      }
      const minutes = remainingMinutes(run);
      if (minutes === 0) {
        // 已经读满计划的分钟数，没有要补读的
        return;
      }
      addPending({
        kind: "resume",
        accountId: run.accountId,
        runId: run.id,
        trigger: run.trigger,
        originRunId: run.originRunId || run.id,
        attempt: run.attempt || 1,
        minutes,
        endedAt: run.endedAt,
      });
      return;
    }
    if (run.status === "failed") {
      handleFailure(run, config, retriesLeft);
    }
    if (run.status === "stopped" && AUTO_TRIGGERS.includes(run.trigger)) {
      // 手动停止了自动运行：当天不再补跑，避免刚停下又被补跑拉起来
      blockCatchups(run.accountId);
      return;
    }
    if (ready && !closing) {
      checkGoal(run.accountId);
    }
  }

  function handleFailure(run, config, childRetriesLeft) {
    const data = store.get();
    const account = findAccount(data, run.accountId);
    const attempt = run.attempt || 1;
    const left = retriesLeftFor(run.trigger, attempt, data.settings.retryCount);
    if (run.errorKind === "login-timeout" && AUTO_TRIGGERS.includes(run.trigger)) {
      // 需要人扫码：重新登录之前不补跑
      waitForLogin(run);
    }
    const minutes = remainingMinutes(run);
    if (RETRYABLE_ERROR_KINDS.includes(run.errorKind) && left > 0 && minutes === 0) {
      console.info(`运行失败时已经读满计划的分钟数，不再重试：账号 ${run.accountId}，运行 ${run.id}`);
    } else if (RETRYABLE_ERROR_KINDS.includes(run.errorKind) && left > 0 && !closing && account && account.enabled) {
      const delay = retryDelayMs(attempt, retryDelaysMs);
      const dueAt = clock.now() + delay;
      addPending({
        kind: "retry",
        accountId: run.accountId,
        failedRunId: run.id,
        originRunId: run.originRunId || run.id,
        attempt: attempt + 1,
        minutes,
        dueAt: formatTime(dueAt),
      });
      console.info(`运行失败，${Math.round(delay / 60000)} 分钟后第 ${attempt} 次重试：账号 ${run.accountId}，运行 ${run.id}`);
      return;
    }
    // 不再重试时由面板代发失败通知的情况：子进程崩溃或超时被结束，来不及发；
    // 或者子进程启动时还有重试次数，出错时没有发通知，但结束时没有安排重试（重试次数调小、账号停用、面板正在停止、已经读满）
    const childSilent = run.errorKind === "error" && childRetriesLeft > 0;
    if ((run.errorKind === "timeout" || run.errorKind === "crash" || childSilent) && config) {
      notify(config, failureNotice(run)).catch((e) => console.warn("发送失败通知出错:", e.message));
    }
  }

  // ---------- 每日目标 ----------

  function blockCatchups(accountId) {
    const today = todayOf();
    state.catchups[accountId] = { ...catchupsOf(accountId, today), blocked: true };
    save();
  }

  function catchupsOf(accountId, today) {
    const record = state.catchups[accountId];
    return isPlainObject(record) && record.date === today ? record : { date: today, count: 0, blocked: false };
  }

  // 自动运行因扫码超时失败：记下要补读的运行，等重新登录。同一天再次超时时以最近的一次为准
  function waitForLogin(run) {
    const today = todayOf();
    state.catchups[run.accountId] = {
      ...catchupsOf(run.accountId, today),
      loginWait: {
        runId: run.id,
        originRunId: run.originRunId || run.id,
        attempt: run.attempt || 1,
        minutes: remainingMinutes(run),
      },
    };
    save();
  }

  // 任何一次运行成功都说明登录有效：解除当天的等待。成功的是「仅登录」时接着补读；
  // 成功的是阅读时不另外补读，结束后照常检查每日目标
  function loginSucceeded(run) {
    const today = todayOf();
    const { loginWait, ...record } = catchupsOf(run.accountId, today);
    if (!isPlainObject(loginWait)) {
      return;
    }
    state.catchups[run.accountId] = record;
    save();
    console.info(`账号 ${run.accountId} 已重新登录，解除今天的补跑等待`);
    if (run.mode !== "login" || closing) {
      return;
    }
    const data = store.get();
    const account = findAccount(data, run.accountId);
    if (!account || !account.enabled) {
      return;
    }
    const { goal } = account;
    if (goal && goal.enabled && clock.now() >= zonedTime(today, goal.checkAt, data.settings.timezone)) {
      // 已过目标检查时间：按每日目标补差额（计入每天的补跑次数）；面板刚启动时由恢复完成后的第一次检查补
      if (ready) {
        checkGoal(run.accountId);
      }
      return;
    }
    if (loginWait.minutes === 0) {
      return;
    }
    const attempt = Number.isInteger(loginWait.attempt) && loginWait.attempt > 0 ? loginWait.attempt : 1;
    const originRunId = typeof loginWait.originRunId === "string" ? loginWait.originRunId : loginWait.runId;
    if (!ready) {
      // 面板刚启动、恢复还没完成：记成立即到期的重试待办，恢复完成后的第一次检查就会执行
      addPending({
        kind: "retry",
        accountId: run.accountId,
        failedRunId: loginWait.runId,
        originRunId,
        attempt: attempt + 1,
        minutes: Number.isInteger(loginWait.minutes) ? loginWait.minutes : null,
        dueAt: formatTime(clock.now()),
      });
      console.info(`扫码登录后补读：面板启动恢复完成后执行（账号 ${run.accountId}，最初运行 ${originRunId}）`);
      return;
    }
    enqueue(
      run.accountId,
      { trigger: "retry", minutes: minutesOption(loginWait.minutes), attempt: attempt + 1, originRunId },
      `扫码登录后补读（最初运行 ${originRunId}${loginWait.minutes > 0 ? `，补读 ${loginWait.minutes} 分钟` : ""}）`
    );
  }

  function checkGoal(accountId) {
    const data = store.get();
    const account = findAccount(data, accountId);
    if (!account || !account.enabled || !account.goal || !account.goal.enabled) {
      return;
    }
    const { timezone } = data.settings;
    const now = clock.now();
    const today = dateInZone(new Date(now), timezone);
    if (now < zonedTime(today, account.goal.checkAt, timezone)) {
      return;
    }
    // 正在运行或还有待办（重试、延后的定时运行）：等它们结束后再检查
    if (runner.isActive(accountId) || state.pending.some((item) => item.accountId === accountId)) {
      return;
    }
    const record = catchupsOf(accountId, today);
    if (record.blocked || record.loginWait || record.count >= MAX_CATCHUPS_PER_DAY) {
      return;
    }
    const window = Math.floor((zonedTime(today, DAY_END_TIME, timezone) - now) / 60000);
    if (window < 1) {
      return;
    }
    const read = todayStats(panelDataDir, accountId, { timezone, now: new Date(now) }).minutes;
    const deficit = account.goal.minutes - read;
    if (deficit <= 0) {
      return;
    }
    const minutes = Math.min(deficit, window);
    const run = enqueue(
      accountId,
      { trigger: "catchup", minutes, goalDeficit: deficit },
      `每日目标补跑（今天已读 ${read}/${account.goal.minutes} 分钟，补 ${minutes} 分钟，今天第 ${record.count + 1} 次）`
    );
    // 加入队列成功才计入当天的次数
    if (run) {
      state.catchups[accountId] = { ...record, count: record.count + 1 };
      save();
    }
  }

  // ---------- 分段阅读 ----------

  const splitKey = (split) => JSON.stringify([split.minutes, split.maxMinutes || null, split.from, split.to, split.minSegment, split.maxSegment]);
  // 今天要读的分钟数：设了上限时在 minutes–maxMinutes 之间随机，排计划时定下来，存在计划的 target 中
  const drawSplitTarget = (split) => {
    const max = Number.isInteger(split.maxMinutes) && split.maxMinutes > split.minutes ? split.maxMinutes : split.minutes;
    return split.minutes + Math.floor(random() * (max - split.minutes + 1));
  };
  // 计划中的今天目标；旧版本排的计划没有 target，按 split.minutes
  const targetOf = (plan, split) => (plan && Number.isInteger(plan.target) && plan.target > 0 ? plan.target : split.minutes);
  const activeSplit = (account) => (account && account.enabled && account.split && account.split.enabled ? account.split : null);

  // 今天的分段计划（不是今天的或格式不对的当作没有）
  function splitPlanOf(accountId, today) {
    const plan = state.splits[accountId];
    return isPlainObject(plan) && plan.date === today && Array.isArray(plan.segments) ? plan : null;
  }

  // 账号设了分段阅读而今天还没有计划（或设置变了）时排出今天的各段：从现在（不早于时段开始）到时段结束，
  // 读今天还差的分钟数。没有设置或停用时删掉今天的计划
  function ensureSplitPlan(account, today, timezone, now) {
    const split = activeSplit(account);
    const plan = splitPlanOf(account.id, today);
    if (!split) {
      if (state.splits[account.id]) {
        delete state.splits[account.id];
        save();
      }
      return null;
    }
    const key = splitKey(split);
    if (plan && plan.key === key) {
      return plan;
    }
    const read = todayStats(panelDataDir, account.id, { timezone, now: new Date(now) }).minutes;
    const target = drawSplitTarget(split);
    // 现在是今天的第几分钟（墙上时间），下一分钟起才排
    const wallMinute = Math.floor((((now + zoneOffsetMs(now, timezone)) % 86400000) + 86400000) % 86400000 / 60000);
    const segments = planSegments({
      total: target - read,
      start: Math.max(minuteOf(split.from), wallMinute + 1),
      end: minuteOf(split.to),
      minSegment: split.minSegment,
      maxSegment: split.maxSegment,
      random,
    }).map(({ time, minutes }) => ({ at: formatTime(zonedTime(today, time, timezone)), time, minutes, status: "planned" }));
    // 设置变了重新排时，已经开始、跳过或取消的段留作记录
    const kept = plan ? plan.segments.filter((segment) => segment.status !== "planned") : [];
    state.splits[account.id] = { date: today, key, target, segments: [...kept, ...segments] };
    save();
    const text = segments.map((segment) => `${segment.time} ${segment.minutes} 分钟`).join("、");
    const goal = target === split.minutes ? `${target} 分钟` : `${target} 分钟（在 ${split.minutes}–${split.maxMinutes} 之间随机）`;
    console.info(
      segments.length > 0
        ? `分段阅读：账号 ${account.id} 今天（${today}）读 ${goal}，排了 ${segments.length} 段：${text}`
        : `分段阅读：账号 ${account.id} 今天（${today}）已读 ${read} 分钟或时段已过，不再排`
    );
    return state.splits[account.id];
  }

  function runSplit(accountId) {
    const data = store.get();
    const account = findAccount(data, accountId);
    const { timezone } = data.settings;
    const now = clock.now();
    const today = dateInZone(new Date(now), timezone);
    const plan = ensureSplitPlan(account || { id: accountId }, today, timezone, now);
    if (!plan) {
      return;
    }
    const planned = plan.segments.filter((segment) => segment.status === "planned");
    if (planned.length === 0) {
      return;
    }
    const split = activeSplit(account);
    const target = targetOf(plan, split);
    const read = todayStats(panelDataDir, accountId, { timezone, now: new Date(now) }).minutes;
    if (read >= target) {
      for (const segment of planned) {
        segment.status = "cancelled";
      }
      save();
      console.info(`分段阅读：账号 ${accountId} 今天已读 ${read} 分钟，达到 ${target} 分钟，取消剩下的 ${planned.length} 段`);
      return;
    }
    const [segment] = planned;
    const dueAt = Date.parse(segment.at);
    if (dueAt > now) {
      return;
    }
    if (now - dueAt >= BUSY_GIVE_UP_MS) {
      segment.status = "skipped";
      save();
      console.info(`分段阅读：账号 ${accountId} 原定 ${segment.time} 的一段已晚了 ${minutesBetween(dueAt, now)} 分钟，跳过`);
      return;
    }
    // 正在运行、排队或还有待办（例如上一段的重试）：等它们结束，下一次检查再试
    if (runner.isActive(accountId) || state.pending.some((item) => item.accountId === accountId)) {
      return;
    }
    const minutes = Math.min(segment.minutes, target - read);
    const run = enqueue(
      accountId,
      { trigger: "split", minutes, delayedMinutes: minutesBetween(dueAt, now) },
      `分段阅读（原定 ${segment.time}，读 ${minutes} 分钟，今天已读 ${read}/${target} 分钟）`
    );
    segment.status = run ? "started" : "skipped";
    if (run) {
      segment.runId = run.id;
    }
    save();
  }

  // ---------- 晚间断签预警 ----------

  // 今天还会自动进行的运行：启用的调度规则今天还会触发，或者每日目标的检查时间还没到（且今天还能补跑）
  // 今天已读够每日目标时不会再补跑，不算
  function moreRunsToday(account, today, timezone, now, minutes) {
    const plan = activeSplit(account) ? splitPlanOf(account.id, today) : null;
    if (plan && plan.segments.some((segment) => segment.status === "planned")) {
      return true;
    }
    const later = (account.schedules || []).some(
      (rule) =>
        rule.enabled &&
        nextRuns(rule, { timezone, from: new Date(now), count: 1 }).some((time) => dateInZone(new Date(time), timezone) === today)
    );
    if (later) {
      return true;
    }
    const { goal } = account;
    if (!goal || !goal.enabled || minutes >= goal.minutes || now >= zonedTime(today, goal.checkAt, timezone)) {
      return false;
    }
    const record = catchupsOf(account.id, today);
    return !record.blocked && !record.loginWait && record.count < MAX_CATCHUPS_PER_DAY;
  }

  function checkinWarningText(account, read, today) {
    const lines = [`今天只读了 ${read} 分钟，还没打卡（每天至少 ${CHECK_IN_MINUTES} 分钟），今天也没有安排其他运行。`];
    const record = catchupsOf(account.id, today);
    if (record.loginWait) {
      lines.push("自动运行等待扫码超时：在面板中扫码登录（「仅登录」即可）后会自动补读。");
    } else if (record.blocked) {
      lines.push("今天手动停止过自动运行，不会再补跑，需要的话请在面板中手动运行。");
    } else {
      lines.push("需要的话请在面板中手动运行。");
    }
    return lines.join("\n");
  }

  function expectsDailyRuns(account) {
    return (
      (account.schedules || []).some((rule) => rule.enabled) || Boolean(account.goal && account.goal.enabled) || Boolean(activeSplit(account))
    );
  }

  function checkCheckin(accountId) {
    const data = store.get();
    const account = findAccount(data, accountId);
    if (!account || !account.enabled) {
      return;
    }
    const { timezone } = data.settings;
    const now = clock.now();
    const today = dateInZone(new Date(now), timezone);
    if (state.checkinWarned[accountId] === today) {
      return;
    }
    let config;
    try {
      config = resolveAccountConfig(data, account, panelDataDir);
    } catch (_) {
      return;
    }
    // 只提醒“每天应该打卡”的账号：有启用的调度规则、每日目标或分段阅读；只手动运行的账号不提醒
    if (!expectsDailyRuns(account)) {
      return;
    }
    // 时间格式不对（手工改过 panel.json）时不提醒；格式与配置项的校验共用一个正则
    const warnAt = String(config.checkinWarningAt).trim();
    if (!config.notifyOnCheckinWarning || !WARN_AT_PATTERN.test(warnAt) || now < zonedTime(today, warnAt, timezone)) {
      return;
    }
    if (runner.isActive(accountId) || state.pending.some((item) => item.accountId === accountId)) {
      return;
    }
    const { minutes, checkedIn } = todayStats(panelDataDir, accountId, { timezone, now: new Date(now) });
    if (checkedIn || moreRunsToday(account, today, timezone, now, minutes)) {
      return;
    }
    // 先记下再发送：发送失败也不在下一分钟重复
    state.checkinWarned[accountId] = today;
    save();
    console.info(`晚间断签预警：账号 ${accountId} 今天只读了 ${minutes} 分钟`);
    const url = publicUrl ? `${publicUrl}#/accounts/${accountId}/live` : "";
    warn(config, checkinWarningText(account, minutes, today), url).catch((e) => console.warn("发送断签预警出错:", e.message));
  }

  // ---------- 待办 ----------

  function runPending(item) {
    const data = store.get();
    const account = findAccount(data, item.accountId);
    if (!account || !account.enabled) {
      console.info(`账号 ${item.accountId} 已删除或停用，丢弃待办（${item.kind}）`);
      return;
    }
    const what = item.kind === "retry" ? "重试" : "延后的定时运行";
    if (runner.isActive(item.accountId)) {
      // 账号正在运行或排队（例如手动运行）：顺延，从原定时间起超过 BUSY_GIVE_UP_MS 才放弃
      const firstDueAt = Date.parse(item.firstDueAt || item.dueAt);
      const now = clock.now();
      if (now - firstDueAt >= BUSY_GIVE_UP_MS) {
        console.info(`账号 ${item.accountId} 从 ${formatTime(firstDueAt)} 起一直在运行或排队，放弃这次${what}，不再执行`);
        return;
      }
      const dueAt = formatTime(now + BUSY_POSTPONE_MS);
      addPending({ ...item, firstDueAt: formatTime(firstDueAt), dueAt });
      console.info(`账号 ${item.accountId} 正在运行或排队，这次${what}顺延到 ${dueAt}`);
      return;
    }
    if (item.kind === "retry") {
      enqueue(
        item.accountId,
        { trigger: "retry", minutes: minutesOption(item.minutes), attempt: item.attempt, originRunId: item.originRunId },
        `失败重试（第 ${item.attempt} 次尝试，最初运行 ${item.originRunId}）`
      );
    } else if (item.kind === "schedule") {
      // 因账号忙而顺延过时从第一次到期算起，记录的延后包括顺延的时间
      const late = minutesBetween(Date.parse(item.firstDueAt || item.dueAt), clock.now());
      // 旧版本写入的待办没有分钟数：按规则现在的设置定
      const drawn = minutesOption(item.minutes)
        ? { minutes: item.minutes, minutesRange: validRange(item.minutesRange) }
        : drawMinutes(((findAccount(store.get(), item.accountId) || {}).schedules || []).find((rule) => rule.id === item.scheduleId), random);
      enqueue(
        item.accountId,
        { trigger: "schedule", scheduleId: item.scheduleId, delayedMinutes: item.delayedMinutes + late, ...drawn },
        `定时触发（规则 ${item.scheduleId}，随机延后 ${item.delayedMinutes} 分钟）`
      );
    }
  }

  function tick() {
    if (!ready || closing) {
      return;
    }
    const now = clock.now();
    const due = state.pending.filter((item) => item.kind !== "resume" && Date.parse(item.dueAt) <= now);
    if (due.length > 0) {
      state.pending = state.pending.filter((item) => !due.includes(item));
      save();
      for (const item of due.sort((a, b) => a.dueAt.localeCompare(b.dueAt))) {
        runPending(item);
      }
    }
    for (const account of store.get().accounts) {
      runSplit(account.id);
      checkGoal(account.id);
      checkCheckin(account.id);
    }
    // 删除了的账号不再保留分段计划
    for (const accountId of Object.keys(state.splits)) {
      if (!findAccount(store.get(), accountId)) {
        delete state.splits[accountId];
      }
    }
    state.lastCheckAt = formatTime(now);
    save();
  }

  // ---------- 启动恢复 ----------

  // 上次启动以来被中断的运行（面板停止时由运行队列标记，或崩溃后由 markInterruptedRuns 标记）
  for (const { meta } of interrupted) {
    if (meta && meta.mode === "read") {
      handleFinished({ ...meta, status: "interrupted" });
    }
  }

  function recoverInterrupted(now, grace) {
    const items = state.pending.filter((item) => item.kind === "resume");
    state.pending = state.pending.filter((item) => item.kind !== "resume");
    save();
    for (const item of items) {
      const endedAt = Date.parse(item.endedAt);
      if (!AUTO_TRIGGERS.includes(item.trigger)) {
        continue;
      }
      if (grace === 0 || Number.isNaN(endedAt) || now - endedAt > grace) {
        console.info(`被中断的运行 ${item.runId}（账号 ${item.accountId}）已超过补触发宽限时间，不恢复`);
        continue;
      }
      const account = findAccount(store.get(), item.accountId);
      if (!account || !account.enabled) {
        continue;
      }
      enqueue(
        item.accountId,
        { trigger: "resume", minutes: minutesOption(item.minutes), attempt: item.attempt, originRunId: item.originRunId },
        `恢复被中断的运行 ${item.runId}${item.minutes > 0 ? `（补读剩余 ${item.minutes} 分钟）` : ""}`
      );
    }
  }

  // 停机期间错过的调度：每条规则只补触发最近错过的一次，并且要在宽限时间以内
  function recoverMissedSchedules(now, grace) {
    if (!lastCheckAtBefore || grace === 0) {
      return;
    }
    const lastCheck = Date.parse(lastCheckAtBefore);
    // 只需要宽限时间以内的触发时间：从宽限时间的起点（不早于上次检查）往后找。调度规则最细到每分钟一次，
    // 宽限时间有多少分钟就最多有多少次，高频规则加上长时间停机也不会漏掉最近的一次
    const windowStart = Math.max(lastCheck, now - grace - 60000);
    const lookup = Math.ceil(grace / 60000) + 2;
    const data = store.get();
    const { timezone } = data.settings;
    for (const account of data.accounts) {
      if (!account.enabled) {
        continue;
      }
      for (const rule of account.schedules || []) {
        if (!rule.enabled) {
          continue;
        }
        const label = `账号 ${account.id}，规则 ${rule.id}（${describeSchedule(rule)}）`;
        const missed = nextRuns(rule, { timezone, from: new Date(windowStart), count: lookup })
          .map((time) => Date.parse(time))
          .filter((time) => time < startedAt && now - time <= grace);
        if (missed.length === 0) {
          // 宽限时间以内没有错过的；更早的只记录日志
          const [earliest] = nextRuns(rule, { timezone, from: new Date(lastCheck), count: 1 }).map((time) => Date.parse(time));
          if (earliest !== undefined && earliest < startedAt) {
            console.info(`停机期间错过了调度 ${label}（最早 ${formatTime(earliest)}），已超过补触发宽限时间，不补触发`);
          }
          continue;
        }
        const latest = missed.at(-1);
        enqueue(
          account.id,
          { trigger: "schedule", scheduleId: rule.id, delayedMinutes: minutesBetween(latest, now), ...drawMinutes(rule, random) },
          `补触发停机期间错过的调度（${label}，原定 ${formatTime(latest)}）`
        );
      }
    }
  }

  // 过期的待办：停机期间到期、超过宽限时间的丢弃，其余由随后的 tick 执行
  function dropExpired(now, grace) {
    const expired = state.pending.filter((item) => item.kind !== "resume" && now - Date.parse(item.dueAt) > Math.max(grace, tickMs));
    if (expired.length === 0) {
      return;
    }
    state.pending = state.pending.filter((item) => !expired.includes(item));
    save();
    for (const item of expired) {
      console.info(`账号 ${item.accountId} 的待办（${item.kind}，原定 ${item.dueAt}）已超过补触发宽限时间，不再执行`);
    }
  }

  function recover() {
    if (ready || closing) {
      return;
    }
    const now = clock.now();
    const grace = graceMs();
    recoverInterrupted(now, grace);
    recoverMissedSchedules(now, grace);
    dropExpired(now, grace);
    ready = true;
    tick();
  }

  // 账号被删除或停用时丢弃它的全部待办
  const unsubscribe = store.subscribe(() => {
    const data = store.get();
    const keep = state.pending.filter((item) => {
      const account = findAccount(data, item.accountId);
      return item.kind === "resume" || (account && account.enabled);
    });
    if (keep.length !== state.pending.length) {
      state.pending = keep;
      save();
    }
  });

  save();

  return {
    fireSchedule,
    handleFinished,
    tick,
    recover,

    start() {
      startupTimer = clock.setTimeout(() => {
        startupTimer = null;
        recover();
        tickTimer = clock.setInterval(tick, tickMs);
      }, startupDelayMs);
    },

    // 账号的待办与今天的补跑次数，供页面显示
    accountStatus(accountId, timezone = settings().timezone) {
      const today = dateInZone(new Date(clock.now()), timezone);
      const pending = state.pending
        .filter((item) => item.accountId === accountId && item.kind !== "resume")
        .map(({ kind, dueAt, attempt, minutes, scheduleId }) => ({ kind, dueAt, attempt, minutes, scheduleId }))
        .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
      const { count, blocked, loginWait } = catchupsOf(accountId, today);
      const plan = splitPlanOf(accountId, today);
      return {
        pending,
        catchups: { count, max: MAX_CATCHUPS_PER_DAY, blocked: Boolean(blocked), waitingLogin: Boolean(loginWait) },
        split: plan
          ? {
              date: plan.date,
              target: Number.isInteger(plan.target) ? plan.target : null,
              segments: plan.segments.map(({ at, minutes, status }) => ({ at, minutes, status })),
            }
          : null,
      };
    },

    // 分段阅读的设置变了：下一次检查时按新设置重新排今天剩下的段（已经开始的段不受影响）
    refreshSplit(accountId) {
      const plan = state.splits[accountId];
      if (plan) {
        plan.key = "";
        save();
      }
      if (ready && !closing) {
        runSplit(accountId);
      }
    },

    // 面板开始停止：不再安排新的重试与补跑，被中断的运行仍会记下
    beginClose() {
      closing = true;
      if (startupTimer) {
        clock.clearTimeout(startupTimer);
      }
      if (tickTimer) {
        clock.clearInterval(tickTimer);
      }
    },

    close() {
      this.beginClose();
      unsubscribe();
      if (ready) {
        state.lastCheckAt = formatTime(clock.now());
      }
      save();
    },
  };
}

module.exports = {
  STARTUP_DELAY_MS,
  createPlanner,
  zonedTime,
};
