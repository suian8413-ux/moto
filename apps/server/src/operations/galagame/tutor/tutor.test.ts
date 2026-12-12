/**
 * Tutor engine decision-matrix tests (R10). These verify the DECISIONS, not the
 * interface: the same unit must produce genuinely different teaching plans for
 * different learner states, and misconception must change the method, not repeat it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessUnitState,
  chooseStrategy,
  nextStepOf,
  type NextStepCandidate,
  type UnitEvidence,
} from "./engine.js";

const base: UnitEvidence = { mark: null, openQuestions: 0, misconceptions: [], transferEvidence: false };

test("状态机：证据优先级——误解压过一切自报标记", () => {
  assert.equal(assessUnitState({ ...base, misconceptions: [{ content: "把索引当成排序" }] }), "misconceived");
  assert.equal(
    assessUnitState({ ...base, mark: "understood", misconceptions: [{ content: "误解" }] }),
    "misconceived",
    "即使自报已理解，未解决误解也必须压制状态",
  );
});

test("状态机：自报已理解但有未解决疑问 = partial（避免一次自报=完全掌握）", () => {
  assert.equal(assessUnitState({ ...base, mark: "understood" }), "mastered");
  assert.equal(assessUnitState({ ...base, mark: "understood", openQuestions: 2 }), "partial");
});

test("状态机：confused 自报映射 partial；纯疑问无标记也是 partial；无证据 = unexposed", () => {
  assert.equal(assessUnitState({ ...base, mark: "confused" }), "partial");
  assert.equal(assessUnitState({ ...base, openQuestions: 1 }), "partial");
  assert.equal(assessUnitState(base), "unexposed");
  assert.equal(assessUnitState({ ...base, mark: "learning" }), "learning");
});

test("策略矩阵：同一单元在不同学习者状态下产生合理不同的教学计划", () => {
  const mathUnexposed = chooseStrategy("unexposed", "math");
  const codeUnexposed = chooseStrategy("unexposed", "code");
  const learning = chooseStrategy("learning", "code");
  const partial = chooseStrategy("partial", "code");
  const misconceived = chooseStrategy("misconceived", "code");
  const mastered = chooseStrategy("mastered", "code");
  // 不同的知识类型 → 不同的入门策略
  assert.deepEqual(mathUnexposed.strategies, ["layered", "derivation"]);
  assert.deepEqual(codeUnexposed.strategies, ["case", "layered"]);
  // 进行中 → 直接讲解衔接；部分理解 → 先问后讲
  assert.deepEqual(learning.strategies, ["direct"]);
  assert.deepEqual(partial.strategies, ["socratic", "layered"]);
  // 误解 → 换方法（类比+反例），绝不与进行中/部分理解的重合
  assert.deepEqual(misconceived.strategies, ["analogy", "counterexample"]);
  assert.notDeepEqual(misconceived.strategies, learning.strategies);
  assert.match(misconceived.directive, /不要重复之前失败的讲法/);
  // 掌握 → 练习验证而非再讲一遍，难度上调
  assert.deepEqual(mastered.strategies, ["exercise"]);
  assert.match(mastered.directive, /检验性练习/);
  assert.equal(mastered.difficulty, "higher");
  assert.equal(misconceived.difficulty, "lower");
  // 每条 directive 都是可执行的具体指令，而不是空话
  for (const plan of [mathUnexposed, codeUnexposed, learning, partial, misconceived, mastered])
    assert.ok(plan.directive.length > 40, `directive 必须具体：${plan.directive}`);
});

test("策略矩阵：迁移态推进后续单元并压缩本单元", () => {
  const plan = chooseStrategy("transferable", "document");
  assert.deepEqual(plan.strategies, ["case", "direct"]);
  assert.match(plan.directive, /迁移案例/);
  assert.equal(plan.difficulty, "higher");
});

test("下一步规划：误解 > 疑问澄清 > 复习 > 继续 > 未开始", () => {
  const candidate = (
    overrides: Partial<NextStepCandidate> & { unitId: string; order: number },
  ): NextStepCandidate => ({
    understanding: "unexposed",
    openQuestions: 0,
    misconceptions: 0,
    reviewDue: false,
    lastMarkedAt: null,
    ...overrides,
  });
  // 无候选 → null（不得虚构）；唯一未接触单元 → 合理的 start 建议
  assert.equal(nextStepOf([]), null);
  assert.deepEqual(nextStepOf([candidate({ unitId: "a", order: 0 })]), {
    unitId: "a",
    reason: "start",
  });

  const units = [
    candidate({ unitId: "start", order: 0 }),
    candidate({
      unitId: "learning",
      order: 1,
      understanding: "learning",
      lastMarkedAt: "2026-12-11T00:00:00Z",
    }),
    candidate({ unitId: "review", order: 2, understanding: "mastered", reviewDue: true }),
    candidate({ unitId: "clarify", order: 3, understanding: "partial", openQuestions: 2 }),
    candidate({ unitId: "fix", order: 4, understanding: "misconceived", misconceptions: 1 }),
  ];
  assert.equal(nextStepOf(units)!.unitId, "fix", "误解优先于一切");
  assert.equal(nextStepOf(units.filter((u) => u.unitId !== "fix"))!.unitId, "clarify");
  assert.equal(nextStepOf(units.filter((u) => !["fix", "clarify"].includes(u.unitId)))!.unitId, "review");
  assert.equal(
    nextStepOf(units.filter((u) => !["fix", "clarify", "review"].includes(u.unitId)))!.unitId,
    "learning",
    "进行中按最近标记续学",
  );
  assert.equal(nextStepOf([units[0]!])!.unitId, "start");
});
