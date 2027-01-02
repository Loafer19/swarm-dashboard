import assert from "node:assert/strict";
import test from "node:test";
import {
  emptyRulesForm,
  ruleNodeChoices,
  rulesFieldErrors,
  rulesFromProject,
  rulesPayload,
  toggleInOrder,
} from "./projectRules.js";

test("empty project rules stay unrestricted", () => {
  assert.deepEqual(rulesFromProject({ name: "Bare" }), emptyRulesForm());
  assert.deepEqual(rulesFromProject({ rules: null }), emptyRulesForm());
  const payload = rulesPayload(emptyRulesForm());
  assert.equal(payload.budgetCapUsd, null);
  assert.deepEqual(payload.allowedNodes, []);
  assert.deepEqual(payload.allowedClis, []);
  assert.deepEqual(payload.branchRules, []);
  assert.equal(payload.commitAuthorName, "");
  assert.equal(payload.commitAuthorEmail, "");
  assert.equal(payload.prDraftByDefault, false);
  assert.equal(payload.conventions, "");
  assert.deepEqual(rulesFieldErrors(emptyRulesForm()), {});
});

test("project rules keep a zero budget and drop incomplete branch rows", () => {
  const form = rulesFromProject({
    rules: {
      budgetCapUsd: 0,
      allowedNodes: ["local", "local", " edge "],
      allowedClis: ["Codex", "nope", "grok", "grok"],
      branchRules: [
        { glob: " Modules/Multimodal/** ", baseBranch: " feat/multimodal " },
        { glob: "", baseBranch: "" },
        { glob: "web/**", baseBranch: "main" },
      ],
      commitAuthorName: " Ada ",
      commitAuthorEmail: " ada@example.com ",
      prDraftByDefault: true,
      conventions: "  ship small  ",
    },
  });
  assert.equal(form.budgetCapUsd, "0");
  assert.equal(form.prDraftByDefault, true);
  const payload = rulesPayload(form);
  assert.equal(payload.budgetCapUsd, 0);
  assert.deepEqual(payload.allowedNodes, ["local", "edge"]);
  assert.deepEqual(payload.allowedClis, ["grok", "codex"]);
  assert.deepEqual(payload.branchRules, [
    { glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" },
    { glob: "web/**", baseBranch: "main" },
  ]);
  assert.equal(payload.commitAuthorName, "Ada");
  assert.equal(payload.commitAuthorEmail, "ada@example.com");
  assert.equal(payload.prDraftByDefault, true);
  assert.equal(payload.conventions, "ship small");
  assert.deepEqual(toggleInOrder(["codex"], "grok", ["grok", "claude", "codex"]), ["grok", "codex"]);
  assert.deepEqual(toggleInOrder(["grok", "codex"], "grok", ["grok", "claude", "codex"]), ["codex"]);
});

test("project rules reject a bad budget, email, and half-filled branch row", () => {
  const form = {
    ...emptyRulesForm(),
    budgetCapUsd: "-1",
    commitAuthorEmail: "ada",
    branchRules: [{ glob: "web/**", baseBranch: "" }],
  };
  const errors = rulesFieldErrors(form);
  assert.equal(errors.budget, "Use 0 or more");
  assert.equal(errors.email, "Enter an email address");
  assert.equal(errors.branch, "Add both a path and a base branch");
  assert.equal(rulesPayload({ ...emptyRulesForm(), budgetCapUsd: "12.5" }).budgetCapUsd, 12.5);
  assert.deepEqual(rulesFieldErrors({ ...emptyRulesForm(), budgetCapUsd: "0", commitAuthorEmail: "a@b" }), {});
});

test("saved project rules reload into the same form", () => {
  const form = {
    ...emptyRulesForm(),
    budgetCapUsd: "0",
    allowedNodes: ["edge", "local"],
    allowedClis: ["codex", "grok"],
    branchRules: [
      { glob: " Modules/Multimodal/** ", baseBranch: " feat/multimodal " },
      { glob: "web/**", baseBranch: "" },
    ],
    commitAuthorName: " Ada ",
    commitAuthorEmail: " ada@example.com ",
    prDraftByDefault: true,
    conventions: " ship small ",
  };
  const reloaded = rulesFromProject({ rules: rulesPayload(form) });
  assert.equal(reloaded.budgetCapUsd, "0");
  assert.deepEqual(reloaded.allowedNodes, ["edge", "local"]);
  assert.deepEqual(reloaded.allowedClis, ["grok", "codex"]);
  assert.deepEqual(reloaded.branchRules, [{ glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" }]);
  assert.equal(reloaded.commitAuthorName, "Ada");
  assert.equal(reloaded.commitAuthorEmail, "ada@example.com");
  assert.equal(reloaded.prDraftByDefault, true);
  assert.equal(reloaded.conventions, "ship small");
});

test("machine choices follow the mission catalog", () => {
  const choices = ruleNodeChoices(
    [
      { id: "local", name: "Local (Hub)", status: "online" },
      { id: "edge", name: "Edge", status: "offline" },
      { id: "edge", name: "Edge duplicate", status: "online" },
    ],
    ["local", "retired"]
  );
  assert.deepEqual(choices.map((choice) => choice.value), ["local", "edge", "retired"]);
  assert.equal(choices[0].label, "Local (Hub)");
  assert.equal(choices[0].tooltip, "Local (Hub) is online");
  assert.equal(choices[1].tooltip, "Edge is offline");
  assert.equal(choices[2].label, "retired");
});
