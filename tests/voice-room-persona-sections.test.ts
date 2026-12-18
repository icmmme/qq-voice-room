import assert from "node:assert/strict";
import test from "node:test";
import {
  NO_TOOLS_LINE,
  NO_WEB_TOOLS_LINE,
  renderPersonaSections,
  renderedSectionIds,
  type PersonaRenderInput,
} from "../src/voice-room/persona-sections.js";

const BASE: PersonaRenderInput = {
  characterName: "朝雾凛",
  offeredTools: [],
  mode: "main",
  isAmbient: false,
};
const WEB = ["web_search", "web_fetch"] as const;
const ALL = ["web_search", "web_fetch", "history_search", "project_info"] as const;

test("the system prompt is byte-identical for the same turn shape", () => {
  // The provider's prefix cache only hits when nothing dynamic leaks into the prompt.
  for (const offeredTools of [[], [...WEB], [...ALL]]) {
    const input = { ...BASE, offeredTools };
    assert.equal(renderPersonaSections(input), renderPersonaSections(input));
  }
  // The name is the one intentional input: a different character is a different prompt.
  assert.notEqual(renderPersonaSections(BASE), renderPersonaSections({ ...BASE, characterName: "白川桃" }));
});

test("a section renders only when its tool, mode and ambient gates all pass", () => {
  const ids = (input: PersonaRenderInput) => renderedSectionIds(input);

  assert.ok(!ids(BASE).includes("tools.web_search"), "no offered tool, no tool note");
  assert.ok(!ids(BASE).includes("rules.search-first"), "the search rule needs a web tool");
  assert.ok(ids({ ...BASE, offeredTools: [...WEB] }).includes("rules.search-first"));
  assert.ok(!ids({ ...BASE, offeredTools: ["history_search"] }).includes("rules.search-first"),
    "a local tool alone does not unlock the search rule");

  assert.ok(ids(BASE).includes("rules.style.main"));
  assert.ok(!ids({ ...BASE, mode: "fun" }).includes("rules.style.main"), "fun mode replaces the peer style rule");
  assert.ok(ids({ ...BASE, mode: "fun" }).includes("fun.mode"));
  assert.ok(ids({ ...BASE, mode: "fun", offeredTools: [...WEB] }).includes("fun.grounding"));
  assert.ok(!ids({ ...BASE, mode: "fun" }).includes("fun.grounding"), "the fun grounding note needs a web tool");

  assert.ok(!ids(BASE).includes("ambient.output"));
  assert.ok(ids({ ...BASE, isAmbient: true }).includes("ambient.output"));
});

test("a turn without tools says so instead of silently dropping the contract", () => {
  const offline = renderPersonaSections(BASE);
  assert.ok(offline.includes(NO_TOOLS_LINE));
  assert.ok(!offline.includes("- web_search："));

  // An ambient candidate never gets a tool, whatever the caller offered.
  const ambient = renderPersonaSections({ ...BASE, isAmbient: true, offeredTools: [...ALL] });
  assert.ok(ambient.includes(NO_TOOLS_LINE));
  assert.ok(!ambient.includes("- web_search："), "an ambient turn must not promise a lookup");
});

test("a turn with local tools but no web tool is told it cannot search", () => {
  const localOnly = renderPersonaSections({ ...BASE, offeredTools: ["history_search", "project_info"] });
  assert.ok(localOnly.includes("- history_search："));
  assert.ok(localOnly.includes("- project_info："));
  assert.ok(localOnly.includes(NO_WEB_TOOLS_LINE));
  assert.ok(!localOnly.includes("- web_search："));

  const withWeb = renderPersonaSections({ ...BASE, offeredTools: [...ALL] });
  assert.ok(!withWeb.includes(NO_WEB_TOOLS_LINE), "the warning is pointless when a web tool exists");
});

test("every tool mentioned by a prompt is offered on that turn", () => {
  for (let mask = 0; mask < 16; mask++) {
    for (const mode of ["main", "fun"] as const) {
      for (const isAmbient of [true, false]) {
        const offeredTools = ALL.filter((_, index) => mask & (1 << index));
        const input = { ...BASE, mode, isAmbient, offeredTools };
        const text = renderPersonaSections(input);
        for (const tool of ALL) {
          const expected = !isAmbient && offeredTools.includes(tool);
          assert.equal(text.includes(tool), expected, tool + " " + mask);
          assert.equal(renderedSectionIds(input).includes("tools." + tool), expected);
        }
      }
    }
  }
});

test("the rules block keeps its heading and its numbering", () => {
  const prompt = renderPersonaSections({ ...BASE, offeredTools: [...ALL] });
  assert.ok(prompt.includes("硬规则（违反即事故）："));
  for (const rule of ["1. 回答必须基于", "1b. 主动搜索是第一直觉", "1c. 看图是主动能力",
    "2. 隐私与自身架构唯一真相源", "3. 不替维护者", "4. 像群里懂技术也懂产品的熟人同侪", "5. 绝对不用 Markdown", "6. 不主动推广",
    "7. 边界与信任", "7c. 指代消歧与画像使用"]) {
    assert.ok(prompt.includes(rule), `missing rule: ${rule}`);
  }
});

test("readability and evidence selection survive the actual tool gates", () => {
  const main = renderPersonaSections({ ...BASE, offeredTools: ALL });
  for (const cue of ["适用条件", "证据足以回答就停", "陌生术语", "选择标准", "短答不重复总结", "不扩大本轮问题的范围"]) {
    assert.ok(main.includes(cue), cue);
  }
  const offline = renderPersonaSections(BASE);
  assert.match(offline, /适用条件/);
  assert.doesNotMatch(offline, /web_search|web_fetch|project_info/);
  assert.doesNotMatch(renderPersonaSections({ ...BASE, mode: "fun" }), /陌生术语/);
});

test("the character name is substituted everywhere it is templated", () => {
  const prompt = renderPersonaSections({ ...BASE, characterName: "白川桃", offeredTools: [...WEB] });
  assert.ok(prompt.includes("你是「白川桃」"));
  assert.ok(prompt.includes("自己是 白川桃"));
  assert.ok(prompt.includes("保留「白川桃」自然利落的说话底色"));
  assert.ok(!prompt.includes("{name}"), "no placeholder survives rendering");
});
