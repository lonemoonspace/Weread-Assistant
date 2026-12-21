const { DEFAULT_RUN_MINUTES, MAX_RUN_MINUTES } = require("./schedules");

// 0.6.2 及以前，每次读多久来自运行配置：duration（阅读时长，内置默认 10 分钟）、durationMax（阅读时长上限）
// 与更早的 durationJitter（在阅读时长之上随机多读 0 到该值分钟）。之后改为每条调度规则自己的 minutes / maxMinutes，
// 手动运行时现填。这里把旧字段按每个账号实际生效的值换算到它的调度规则上，再从全局默认与账号覆盖中删除。
// 用于启动迁移（只做一次，记在 panel.json 的 migrations 中）、导入旧版备份与命令行只读打开旧数据
const LEGACY_KEYS = ["duration", "durationMax", "durationJitter"];
const LEGACY_DEFAULT_DURATION = 10;
const LEGACY_DURATION_MIGRATION = "duration-to-schedules";

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// 手工写入或很早的版本保存的可能是字符串（例如 "30"），与当时的运行时一样按整数解析；无效的值视为没有设置
function intOf(value) {
  if (Number.isInteger(value)) {
    return value;
  }
  return typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number.parseInt(value, 10) : undefined;
}

const clamp = (value) => Math.min(Math.max(value, 1), MAX_RUN_MINUTES);

// 账号在旧版本中每次读的分钟数范围 { min, max }：账号覆盖 > 全局默认 > 内置默认
function legacyRange(defaults, overrides) {
  const pick = (key) => {
    const own = intOf(overrides[key]);
    return own === undefined ? intOf(defaults[key]) : own;
  };
  const duration = pick("duration");
  const min = clamp(duration === undefined || duration < 1 ? LEGACY_DEFAULT_DURATION : duration);
  const durationMax = pick("durationMax");
  const jitter = pick("durationJitter");
  let max = min;
  if (durationMax !== undefined && durationMax > min) {
    max = clamp(durationMax);
  } else if (durationMax === undefined && jitter !== undefined && jitter > 0) {
    max = clamp(min + jitter);
  }
  return { min, max };
}

const hasLegacy = (values) => isPlainObject(values) && LEGACY_KEYS.some((key) => Object.hasOwn(values, key));

// 就地修改 defaults 与 accounts（各账号的 overrides 与 schedules），返回改动的项数；没有旧字段时什么都不改。
// 已经写了分钟数的调度规则不变
function moveLegacyDuration(defaults, accounts) {
  const base = isPlainObject(defaults) ? defaults : {};
  const list = accounts.filter(isPlainObject);
  if (!hasLegacy(base) && !list.some((account) => hasLegacy(account.overrides))) {
    return 0;
  }
  let changed = 0;
  for (const account of list) {
    const overrides = isPlainObject(account.overrides) ? account.overrides : {};
    const { min, max } = legacyRange(base, overrides);
    for (const rule of Array.isArray(account.schedules) ? account.schedules : []) {
      if (isPlainObject(rule) && !Object.hasOwn(rule, "minutes")) {
        rule.minutes = min;
        if (max > min) {
          rule.maxMinutes = max;
        }
        changed += 1;
      }
    }
    for (const key of LEGACY_KEYS) {
      if (Object.hasOwn(overrides, key)) {
        delete overrides[key];
        changed += 1;
      }
    }
  }
  for (const key of LEGACY_KEYS) {
    if (Object.hasOwn(base, key)) {
      delete base[key];
      changed += 1;
    }
  }
  return changed;
}

// 命令行只读打开面板数据（export）时不执行启动迁移：还没迁移过的数据在内存中换算一份，不写回文件
function withLegacyDurationMoved(data) {
  if (data.migrations.includes(LEGACY_DURATION_MIGRATION)) {
    return data;
  }
  const copy = JSON.parse(JSON.stringify(data));
  moveLegacyDuration(copy.defaults, copy.accounts);
  return copy;
}

module.exports = {
  DEFAULT_RUN_MINUTES,
  LEGACY_DURATION_MIGRATION,
  legacyRange,
  moveLegacyDuration,
  withLegacyDurationMoved,
};
