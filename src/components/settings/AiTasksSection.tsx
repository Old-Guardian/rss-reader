"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  availableEfforts,
  effortLabel,
  type EffortLevel,
} from "@/lib/ai/effort";
import { SaveBar, Select, SettingRow, SettingsCard } from "./primitives";
import {
  TASK_META,
  type AITask,
  type ModelDTO,
  type ProviderDTO,
  type TaskSettingDTO,
} from "./ai-types";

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
  const [lastSavedRef, setLastSavedRef] = useState(savedTasks);
  const [saving, setSaving] = useState(false);

  if (savedTasks !== lastSavedRef) {
    setLastSavedRef(savedTasks);
    setDraft(savedTasks);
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
        onSaved(d.data);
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
        };
        const effectiveModelId =
          row.modelId ?? (task !== "chat" ? chatTask?.modelId ?? null : null);
        const effectiveModel = effectiveModelId
          ? modelsById.get(effectiveModelId)?.model ?? null
          : null;
        const efforts = effectiveModel ? availableEfforts(effectiveModel) : [];

        return (
          <SettingRow
            key={task}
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
        );
      })}
    </SettingsCard>
  );
}
