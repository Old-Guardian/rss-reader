"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { CardSkeleton, LANGUAGES, SaveBar, Select, SettingRow, SettingsCard } from "./primitives";
import { AiProvidersSection } from "./AiProvidersSection";
import { AiTasksSection } from "./AiTasksSection";
import { AgentsSection, CustomInstructionsCard } from "./AgentsSection";
import { PresetCommandsSection } from "./PresetCommandsSection";
import type { ProviderDTO, TaskSettingDTO } from "./ai-types";

export function AiSection() {
  const [loaded, setLoaded] = useState(false);
  const [providers, setProviders] = useState<ProviderDTO[]>([]);
  const [tasks, setTasks] = useState<TaskSettingDTO[]>([]);
  const [savedLanguage, setSavedLanguage] = useState("en");
  const [savedInstructions, setSavedInstructions] = useState("");

  const reloadRegistry = useCallback(async () => {
    const [provRes, taskRes] = await Promise.all([
      fetch("/api/ai/providers"),
      fetch("/api/settings/ai/tasks"),
    ]);
    if (provRes.ok) {
      const pd = await provRes.json();
      setProviders(Array.isArray(pd.data) ? pd.data : []);
    }
    if (taskRes.ok) {
      const td = await taskRes.json();
      setTasks(Array.isArray(td.data) ? td.data : []);
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [, aiRes] = await Promise.all([
          reloadRegistry(),
          fetch("/api/settings/ai"),
        ]);
        if (aiRes.ok) {
          const ad = await aiRes.json();
          setSavedLanguage(ad.data?.language || "en");
          setSavedInstructions(
            typeof ad.data?.customInstructions === "string"
              ? ad.data.customInstructions
              : ""
          );
        }
      } catch {
        toast.error("Couldn't load AI settings");
      } finally {
        setLoaded(true);
      }
    })();
  }, [reloadRegistry]);

  if (!loaded) {
    return (
      <div className="space-y-6">
        <CardSkeleton rows={3} />
        <CardSkeleton rows={5} />
        <CardSkeleton rows={3} />
        <CardSkeleton rows={1} />
        <CardSkeleton rows={1} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <AiProvidersSection providers={providers} onChanged={reloadRegistry} />
      <AiTasksSection providers={providers} savedTasks={tasks} onSaved={setTasks} />
      <AgentsSection providers={providers} />
      <PresetCommandsSection />
      <CustomInstructionsCard
        savedInstructions={savedInstructions}
        onSaved={setSavedInstructions}
      />
      <LanguageCard savedLanguage={savedLanguage} onSaved={setSavedLanguage} />
    </div>
  );
}

function LanguageCard({
  savedLanguage,
  onSaved,
}: {
  savedLanguage: string;
  onSaved: (lang: string) => void;
}) {
  const uid = useId();
  const [language, setLanguage] = useState(savedLanguage);
  const [lastSaved, setLastSaved] = useState(savedLanguage);
  const [saving, setSaving] = useState(false);

  if (savedLanguage !== lastSaved) {
    setLastSaved(savedLanguage);
    setLanguage(savedLanguage);
  }

  const dirty = language !== savedLanguage;

  async function save() {
    setSaving(true);
    try {
      const res = await fetch("/api/settings/ai", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) {
        onSaved(language);
        window.dispatchEvent(new Event("assistant:agents-changed"));
        toast.success("Language saved");
      } else {
        toast.error(d.error || "Couldn't save language");
      }
    } catch {
      toast.error("Couldn't save language");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsCard
      title="Language"
      description="Summaries, answers and daily briefings are written in this language."
      footer={
        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={save}
          onDiscard={() => setLanguage(savedLanguage)}
        />
      }
    >
      <SettingRow
        label="Response language"
        description="Applies to assistant conversations, summaries, and briefings."
        htmlFor={`${uid}-lang`}
      >
        <Select
          id={`${uid}-lang`}
          value={language}
          onChange={(e) => setLanguage(e.target.value)}
          className="max-w-sm"
        >
          {LANGUAGES.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
        </Select>
      </SettingRow>
    </SettingsCard>
  );
}
