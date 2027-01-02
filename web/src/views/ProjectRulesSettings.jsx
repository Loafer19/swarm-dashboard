import React, { useState } from "react";
import { ChevronDown, Feather, GitPullRequest, GitPullRequestDraft, Plus, Server, Sparkles, Terminal, Trash2 } from "lucide-react";
import { Button, Field, Hint, Input, MenuPopover, Segmented, Textarea } from "../ui/index.js";
import {
  branchRowError,
  CLI_VALUES,
  NODE_SEG_MAX,
  ruleNodeChoices,
  toggleInOrder,
} from "./projectRules.js";
import "./project-rules.css";

const CLI_CHOICES = [
  { value: "grok", label: "Grok", icon: Sparkles, tooltip: "Allow Grok" },
  { value: "claude", label: "Claude", icon: Feather, tooltip: "Allow Claude" },
  { value: "codex", label: "Codex", icon: Terminal, tooltip: "Allow Codex" },
];

const CLI_IDLE = "No CLI limit. Missions may use Grok, Claude, or Codex.";
const NODE_IDLE = "No machine limit. Missions may run on any machine.";
const BUDGET_IDLE = "No default cap. A mission keeps the budget it was given.";

function colsClass(count) {
  if (count <= 1) return "project-rules-cols-1";
  if (count === 2) return "project-rules-cols-2";
  if (count === 3) return "project-rules-cols-3";
  return "project-rules-cols-n";
}

function LabelLine({ text, idle, tip }) {
  return (
    <span className="project-rules-label">
      <span>{text}</span>
      {idle ? <Hint content={tip}><span className="project-rules-idle">{idle}</span></Hint> : null}
    </span>
  );
}

// A group of buttons is not one labelled input. A real <label> would toggle the first button.
function GroupField({ label, children, className = "" }) {
  return (
    <div className={"ui-field" + (className ? " " + className : "")}>
      <span className="ui-field-label">{label}</span>
      {children}
    </div>
  );
}

function NodePicker({ choices, selected, onToggle }) {
  const [open, setOpen] = useState(false);
  const labels = choices.filter((choice) => selected.includes(choice.value)).map((choice) => choice.label);
  const summary = labels.length === 0 ? "All" : labels.length === 1 ? labels[0] : labels.length + " machines";
  return (
    <MenuPopover
      open={open}
      onOpenChange={setOpen}
      align="start"
      trigger={(
        <button
          type="button"
          className="ui-select project-rules-picker"
          aria-label={labels.length ? "Allowed machines" : "Allowed machines, no limit"}
          data-field="rules-nodes"
        >
          <Hint content={labels.length ? labels.join(", ") : NODE_IDLE}>
            <span>{summary}</span>
          </Hint>
          <ChevronDown size={14} strokeWidth={1.75} className="ui-select-icon" aria-hidden="true" />
        </button>
      )}
    >
      <div className="project-rules-menu" role="group" aria-label="Allowed machines">
        {choices.map((choice) => {
          const on = selected.includes(choice.value);
          return (
            <button key={choice.value} type="button" aria-pressed={on} className={on ? "on" : ""} data-value={choice.value} onClick={() => onToggle(choice.value)}>
              <Server size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{choice.label}</span>
            </button>
          );
        })}
      </div>
    </MenuPopover>
  );
}

export default function ProjectRulesSettings({ value, onChange, errors = {}, nodes = [] }) {
  const clis = value.allowedClis || [];
  const selectedNodes = value.allowedNodes || [];
  const choices = ruleNodeChoices(nodes, selectedNodes);
  const nodeOrder = choices.map((choice) => choice.value);
  const branchRules = value.branchRules || [];
  const showBranchErrors = Boolean(errors.branch);

  const patch = (next) => onChange({ ...value, ...next });
  const toggleCli = (cli) => patch({ allowedClis: toggleInOrder(clis, cli, CLI_VALUES) });
  const toggleNode = (id) => patch({ allowedNodes: toggleInOrder(selectedNodes, id, nodeOrder) });

  const patchBranch = (index, next) => {
    patch({ branchRules: branchRules.map((row, i) => (i === index ? { ...row, ...next } : row)) });
  };

  return (
    <section className="project-rules glass" data-project-rules="1" aria-label="Rules">
      <div className="project-rules-kicker mono uppercase">Rules</div>

      <div className="overlay-fields">
        <Field label={<LabelLine text="Budget" idle={String(value.budgetCapUsd ?? "").trim() === "" ? "None" : ""} tip={BUDGET_IDLE} />} error={errors.budget || ""}>
          <Input
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={value.budgetCapUsd}
            placeholder="USD"
            aria-label="Default budget cap"
            aria-invalid={errors.budget ? true : undefined}
            data-field="rules-budget"
            className="mono"
            onChange={(e) => patch({ budgetCapUsd: e.target.value })}
          />
        </Field>
        <GroupField label="Pull requests">
          <div className="project-rules-cols-2" data-field="rules-draft">
            <Segmented
              chips
              ariaLabel="Pull request draft"
              options={[
                { value: "off", label: "Default", icon: GitPullRequest, tooltip: "Use the standard behavior: drafts unless the task asks for a ready pull request", selected: value.prDraftByDefault !== true, onSelect: () => patch({ prDraftByDefault: false }) },
                { value: "draft", label: "Draft", icon: GitPullRequestDraft, tooltip: "Open pull requests as drafts", selected: value.prDraftByDefault === true, onSelect: () => patch({ prDraftByDefault: true }) },
              ]}
            />
          </div>
        </GroupField>
      </div>

      <div className="overlay-fields">
        <GroupField label={<LabelLine text="CLIs" idle={clis.length ? "" : "All"} tip={CLI_IDLE} />}>
          <div className="project-rules-cols-3" data-field="rules-clis">
            <Segmented
              toggles
              chips
              ariaLabel={clis.length ? "Allowed CLIs" : "Allowed CLIs, no limit"}
              options={CLI_CHOICES.map((choice) => ({
                ...choice,
                selected: clis.includes(choice.value),
                onSelect: () => toggleCli(choice.value),
              }))}
            />
          </div>
        </GroupField>
        <GroupField label={<LabelLine text="Machines" idle={choices.length > 0 && choices.length <= NODE_SEG_MAX && selectedNodes.length === 0 ? "All" : ""} tip={NODE_IDLE} />}>
          {choices.length > NODE_SEG_MAX ? (
            <NodePicker choices={choices} selected={selectedNodes} onToggle={toggleNode} />
          ) : choices.length > 0 ? (
            <div className={colsClass(choices.length)} data-field="rules-nodes">
              <Segmented
                toggles
                chips
                ariaLabel={selectedNodes.length ? "Allowed machines" : "Allowed machines, no limit"}
                options={choices.map((choice) => ({
                  ...choice,
                  icon: Server,
                  selected: selectedNodes.includes(choice.value),
                  onSelect: () => toggleNode(choice.value),
                }))}
              />
            </div>
          ) : (
            <Hint content={NODE_IDLE}>
              <div className="project-rules-static" data-field="rules-nodes" role="status">All</div>
            </Hint>
          )}
        </GroupField>
      </div>

      <div className="project-rules-head">
        <span className="ui-field-label" id="project-rules-branches">Branches</span>
        <Button variant="ghost" size="md" onClick={() => patch({ branchRules: [...branchRules, { glob: "", baseBranch: "" }] })} data-action="add-branch-rule">
          <Plus size={14} strokeWidth={1.75} aria-hidden="true" /> Add rule
        </Button>
      </div>
      <div className="project-rules-branches" data-field="rules-branches" aria-labelledby="project-rules-branches">
        {branchRules.map((row, index) => {
          const rowError = showBranchErrors ? branchRowError(row) : null;
          return (
            <div key={index} className="project-rules-branch" data-branch-rule-row={index}>
              <Field label="Path" error={rowError?.path || ""}>
                <Input
                  value={row.glob}
                  placeholder="Modules/Multimodal/**"
                  aria-label={"Path glob " + (index + 1)}
                  aria-invalid={rowError?.path ? true : undefined}
                  className="mono"
                  onChange={(e) => patchBranch(index, { glob: e.target.value })}
                />
              </Field>
              <Field label="Base" error={rowError?.base || ""}>
                <Input
                  value={row.baseBranch}
                  placeholder="feat/multimodal"
                  aria-label={"Base branch " + (index + 1)}
                  aria-invalid={rowError?.base ? true : undefined}
                  className="mono"
                  onChange={(e) => patchBranch(index, { baseBranch: e.target.value })}
                />
              </Field>
              <div className="project-rules-branch-remove">
                <span className="ui-field-label project-rules-label-spacer" aria-hidden="true">&nbsp;</span>
                <Button variant="ghost" size="md" className="project-rules-icon-btn" aria-label={"Remove branch rule " + (index + 1)} data-action="remove-branch-rule" onClick={() => patch({ branchRules: branchRules.filter((_, i) => i !== index) })}>
                  <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="overlay-fields">
        <Field label="Author">
          <Input
            value={value.commitAuthorName}
            aria-label="Commit author name"
            autoComplete="off"
            data-field="rules-author-name"
            onChange={(e) => patch({ commitAuthorName: e.target.value })}
          />
        </Field>
        <Field label="Email" error={errors.email || ""}>
          <Input
            type="email"
            value={value.commitAuthorEmail}
            aria-label="Commit author email"
            aria-invalid={errors.email ? true : undefined}
            autoComplete="off"
            inputMode="email"
            data-field="rules-author-email"
            className="mono"
            onChange={(e) => patch({ commitAuthorEmail: e.target.value })}
          />
        </Field>
      </div>

      <Field label="Conventions">
        <Textarea
          rows={3}
          value={value.conventions}
          aria-label="Conventions"
          data-field="rules-conventions"
          onChange={(e) => patch({ conventions: e.target.value })}
        />
      </Field>
    </section>
  );
}
