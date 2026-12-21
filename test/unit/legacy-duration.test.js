const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { legacyRange, moveLegacyDuration, withLegacyDurationMoved } = require("../../src/panel/legacy-duration");

describe("旧版阅读时长换算到调度规则", () => {
  it("按账号实际生效的值：账号覆盖 > 全局默认 > 内置默认 10 分钟", () => {
    assert.deepEqual(legacyRange({}, {}), { min: 10, max: 10 });
    assert.deepEqual(legacyRange({ duration: "30" }, {}), { min: 30, max: 30 });
    assert.deepEqual(legacyRange({ duration: 30, durationMax: 60 }, { duration: 45 }), { min: 45, max: 60 });
    // 上限不大于阅读时长时不随机；账号填 0 表示不随机
    assert.deepEqual(legacyRange({ duration: 30, durationMax: 60 }, { duration: 90 }), { min: 90, max: 90 });
    assert.deepEqual(legacyRange({ duration: 30, durationMax: 60 }, { durationMax: 0 }), { min: 30, max: 30 });
    // 更早的“随机增加”：上限 = 阅读时长 + 增加的分钟数
    assert.deepEqual(legacyRange({ duration: 30, durationJitter: 10 }, {}), { min: 30, max: 40 });
    assert.deepEqual(legacyRange({ duration: 1435, durationJitter: 20 }, {}), { min: 1435, max: 1440 });
  });

  it("写进还没有分钟数的规则，删除旧字段；已有分钟数的规则不变", () => {
    const defaults = { duration: 160, durationMax: 200, speed: "fast" };
    const accounts = [
      { id: "a", overrides: {}, schedules: [{ id: "r1", type: "daily", times: ["06:00"] }, { id: "r2", type: "daily", times: ["07:00"], minutes: 5 }] },
      { id: "b", overrides: { duration: 20, durationMax: 0 }, schedules: [{ id: "r3", type: "interval", hours: 6, minute: 0 }] },
      { id: "c", overrides: { speed: "slow" } },
    ];
    assert.ok(moveLegacyDuration(defaults, accounts) > 0);
    assert.deepEqual(defaults, { speed: "fast" });
    assert.deepEqual(accounts[0].schedules, [
      { id: "r1", type: "daily", times: ["06:00"], minutes: 160, maxMinutes: 200 },
      { id: "r2", type: "daily", times: ["07:00"], minutes: 5 },
    ]);
    assert.deepEqual(accounts[1], { id: "b", overrides: {}, schedules: [{ id: "r3", type: "interval", hours: 6, minute: 0, minutes: 20 }] });
    assert.deepEqual(accounts[2], { id: "c", overrides: { speed: "slow" } });
  });

  it("没有显式写过阅读时长时按旧版的内置默认 10 分钟写进规则，不变成新的默认 30 分钟", () => {
    const defaults = { speed: "fast" };
    const accounts = [
      { id: "a", overrides: {}, schedules: [{ id: "r1", type: "daily", times: ["06:00"] }, { id: "r2", type: "daily", times: ["07:00"], minutes: 45 }] },
      { id: "b", overrides: { durationJitter: 5 }, schedules: [{ id: "r3", type: "daily", times: ["08:00"] }] },
    ];
    assert.ok(moveLegacyDuration(defaults, accounts) > 0);
    assert.deepEqual(defaults, { speed: "fast" });
    assert.deepEqual(accounts[0].schedules, [
      { id: "r1", type: "daily", times: ["06:00"], minutes: 10 },
      { id: "r2", type: "daily", times: ["07:00"], minutes: 45 },
    ]);
    assert.deepEqual(accounts[1].schedules, [{ id: "r3", type: "daily", times: ["08:00"], minutes: 10, maxMinutes: 15 }]);
    assert.deepEqual(accounts[1].overrides, {});
  });

  it("没有旧字段、规则都已写了分钟数（新版本保存的数据）时什么都不改", () => {
    const defaults = { speed: "fast" };
    const accounts = [{ id: "a", overrides: {}, schedules: [{ id: "r1", type: "daily", times: ["06:00"], minutes: 30 }] }, { id: "b" }];
    assert.equal(moveLegacyDuration(defaults, accounts), 0);
    assert.deepEqual(accounts[0].schedules, [{ id: "r1", type: "daily", times: ["06:00"], minutes: 30 }]);
  });

  it("命令行只读打开时在副本上换算；迁移过的数据原样返回", () => {
    const data = { migrations: [], defaults: { duration: 25 }, accounts: [{ id: "a", overrides: {}, schedules: [{ id: "r1", type: "daily", times: ["06:00"] }] }] };
    const moved = withLegacyDurationMoved(data);
    assert.equal(moved.accounts[0].schedules[0].minutes, 25);
    assert.equal(data.defaults.duration, 25, "不修改原数据");
    const migrated = { ...data, migrations: ["duration-to-schedules"] };
    assert.equal(withLegacyDurationMoved(migrated), migrated);
  });
});
