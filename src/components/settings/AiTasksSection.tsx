"use client";

import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import {
  availableEfforts,
  effortLabel,
  type EffortLevel,
} from "@/lib/ai/effort";
import { TASK_INSTRUCTIONS_MAX } from "@/lib/ai/task-instructions-shared";
import { SaveBar, Select, SettingRow, SettingsCard } from "./primitives";
import {
  TASK_META,
  type AITask,
  type ModelDTO,
  type ProviderDTO,
  type TaskSettingDTO,
} from "./ai-types";

const TASK_INSTRUCTIONS_HELP: Record<Exclude<AITask, "chat">, string> = {
  summary:
    "Only affects new article summaries, not briefings. Existing summaries stay unchanged.",
  translation:
    "Only applies when AI translation is used (Google Translate is tried first, and AI runs only as a fallback).",
  briefing: "Applies to both choosing articles (scoring) and writing the briefing.",
  suggestions: "Used for tag and category suggestions.",
};

export function AiTasksSection({
  providers,
  savedTasks,
  onSaved,
}: {
  providers: ProviderDTO[];
  savedTasks: TaskSettingDTO[];
  onSaved: (next: TaskSettingDTO[]) => void;
}) {
  const [draft, setDraft] = useState<TaskSettingDTO[]>(savedTasks);
  const [lastSaved, setLastSaved] = useState<TaskSettingDTO[]>(savedTasks);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState<Set<AITask>>(() => new Set());

  if (savedTasks !== lastSaved) {
    const prevSavedByTask = new Map(lastSaved.map((t) => [t.task, t]));
    const draftByTask = new Map(draft.map((t) => [t.task, t]));
    const merged = savedTasks.map((row) => {
      const prevSaved = prevSavedByTask.get(row.task);
      const draftRow = draftByTask.get(row.task);
      // Keep an unsaved additional-instructions edit across an external
      // registry refresh; every other field resets to the saved value.
      if (
        prevSaved &&
        draftRow &&
        draftRow.instructions !== prevSaved.instructions
      ) {
        return { ...row, instructions: draftRow.instructions };
      }
      return row;
    });
    setLastSaved(savedTasks);
    setDraft(merged);
  }

  function toggleExpanded(task: Exclude<AITask, "chat">) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(task)) next.delete(task);
      else next.add(task);
      return next;
    });
  }

  const modelsById = useMemo(() => {
    const map = new Map<string, { model: ModelDTO; provider: ProviderDTO }>();
    for (const p of providers) {
      for (const m of p.models) {
        map.set(m.id, { model: m, provider: p });
      }
    }
    return map;
  }, [providers]);

  const chatTask = draft.find((t) => t.task === "chat");
  const dirty = JSON.stringify(draft) !== JSON.stringify(savedTasks);

  function updateTask(task: AITask, patch: Partial<TaskSettingDTO>) {
    setDraft((prev) =>
      prev.map((row) => (row.task === task ? { ...row, ...patch } : row))
    );
  }

  async function save() {
    setSaving(true);
    try {
      const res = await fetch("/api/settings/ai/tasks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tasks: draft }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(d.data)) {
        const next = d.data as TaskSettingDTO[];
        setDraft(next);
        setLastSaved(next);
        onSaved(next);
        toast.success("Task defaults saved");
      } else {
        toast.error(d.error || "Couldn't save task defaults");
      }
    } catch {
      toast.error("Couldn't save task defaults");
    } finally {
      setSaving(false);
    }
  }

  const hasModels = modelsById.size > 0;

  return (
    <SettingsCard
      title="Task defaults"
      description="Choose the model and reasoning effort used for each AI task. Unset tasks fall back to Chat default."
      footer={
        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={save}
          onDiscard={() => setDraft(savedTasks)}
        />
      }
    >
      {TASK_META.map(({ task, label, description }) => {
        const row = draft.find((t) => t.task === task) ?? {
          task,
          modelId: null,
          effort: null,
          instructions: "",
        };
        const effectiveModelId =
          row.modelId ?? (task !== "chat" ? chatTask?.modelId ?? null : null);
        const effectiveModel = effectiveModelId
          ? modelsById.get(effectiveModelId)?.model ?? null
          : null;
        const efforts = effectiveModel ? availableEfforts(effectiveModel) : [];
        const isExpanded = task !== "chat" && expanded.has(task);
        const instructionsId = `task-instructions-${task}`;

        return (
          // Full width below the row: the control column gets very narrow while
          // the assistant sidebar is open.
          <div key={task}>
            <SettingRow
              label={label}
              description={description}
              htmlFor={`task-model-${task}`}
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <Select
                  id={`task-model-${task}`}
                  value={row.modelId ?? ""}
                  disabled={!hasModels}
                  onChange={(e) => {
                    const nextModelId = e.target.value || null;
                    updateTask(task, { modelId: nextModelId, effort: null });
                  }}
                  className="min-w-0 flex-1"
                >
                  <option value="">
                    {task === "chat"
                      ? "Unset (first enabled model)"
                      : "Unset (use Chat default)"}
                  </option>
                  {providers
                    .filter((p) => p.models.length > 0)
                    .map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName || m.modelId}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                </Select>

                {efforts.length > 0 && (
                  <Select
                    aria-label={`${label} reasoning effort`}
                    value={row.effort ?? ""}
                    onChange={(e) =>
                      updateTask(task, {
                        effort: (e.target.value || null) as EffortLevel | null,
                      })
                    }
                    className="sm:w-44"
                  >
                    <option value="">Model default</option>
                    {efforts.map((eff) => (
                      <option key={eff} value={eff}>
                        {effortLabel(eff, effectiveModel?.reasoningStyle ?? null)}
                      </option>
                    ))}
                  </Select>
                )}
              </div>
            </SettingRow>
            {task !== "chat" && (
              <div className="-mt-2 space-y-2 pb-4">
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  aria-controls={instructionsId}
                  onClick={() => toggleExpanded(task)}
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {isExpanded ? (
                    <ChevronDown size={13} aria-hidden />
                  ) : (
                    <ChevronRight size={13} aria-hidden />
                  )}
                  Additional instructions
                  {row.instructions.trim().length > 0 && (
                    <span className="ml-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      Set
                    </span>
                  )}
                </button>
                {isExpanded && (
                  <div
                    id={instructionsId}
                    className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-2.5"
                  >
                    <p className="text-[12px] text-muted-foreground">
                      {TASK_INSTRUCTIONS_HELP[task]}
                    </p>
                    <textarea
                      aria-label={`${label} additional instructions`}
                      value={row.instructions}
                      maxLength={TASK_INSTRUCTIONS_MAX}
                      rows={3}
                      onChange={(e) =>
                        updateTask(task, { instructions: e.target.value })
                      }
                      placeholder="Added to the built-in prompt for this task…"
                      className="min-h-20 w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                    />
                    <p className="text-right text-[11px] tabular-nums text-muted-foreground">
                      {row.instructions.length} / {TASK_INSTRUCTIONS_MAX}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </SettingsCard>
  );
}
