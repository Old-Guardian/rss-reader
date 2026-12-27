"use client";

import { useMemo } from "react";
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { formatContext } from "@/components/settings/ai-types";
import { cn } from "@/lib/utils";

export interface ModelPickerModel {
  id: string;
  modelId: string;
  displayName: string | null;
  contextLength?: number | null;
  available?: boolean;
}

export interface ModelPickerProvider {
  id: string;
  name: string;
  models: readonly ModelPickerModel[];
}

export interface ModelPickerProps {
  providers: readonly ModelPickerProvider[];
  value: string;
  onValueChange: (value: string) => void;
  /** When set, adds an ungrouped first row with value "" and this label. */
  emptyOptionLabel?: string;
  id?: string;
  disabled?: boolean;
  size?: "default" | "compact";
  className?: string;
  "aria-label"?: string;
}

interface PickerItem {
  value: string;
  label: string;
  modelId: string;
  providerName: string;
  contextText: string | null;
}

interface PickerGroup {
  key: string;
  value: string;
  items: PickerItem[];
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-border bg-muted px-1 font-sans text-[11px] leading-4">
      {children}
    </kbd>
  );
}

function filterModelItem(item: PickerItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    item.label.toLowerCase().includes(q) ||
    item.modelId.toLowerCase().includes(q) ||
    item.providerName.toLowerCase().includes(q)
  );
}

export function ModelPicker({
  providers,
  value,
  onValueChange,
  emptyOptionLabel,
  id,
  disabled,
  size = "default",
  className,
  "aria-label": ariaLabel,
}: ModelPickerProps) {
  const groups = useMemo<PickerGroup[]>(() => {
    const result: PickerGroup[] = [];
    if (emptyOptionLabel !== undefined) {
      result.push({
        key: "__empty__",
        value: "",
        items: [
          {
            value: "",
            label: emptyOptionLabel,
            modelId: "",
            providerName: "",
            contextText: null,
          },
        ],
      });
    }
    for (const provider of providers) {
      if (provider.models.length === 0) continue;
      result.push({
        key: provider.id,
        value: provider.name,
        items: provider.models.map((model) => {
          const baseName = model.displayName || model.modelId;
          const label =
            model.available === false ? `${baseName} (unavailable)` : baseName;
          return {
            value: model.id,
            label,
            modelId: model.modelId,
            providerName: provider.name,
            contextText:
              model.contextLength && model.contextLength > 0
                ? formatContext(model.contextLength)
                : null,
          };
        }),
      });
    }
    return result;
  }, [providers, emptyOptionLabel]);

  const selectedItem = useMemo<PickerItem | null>(() => {
    for (const group of groups) {
      const match = group.items.find((item) => item.value === value);
      if (match) return match;
    }
    return null;
  }, [groups, value]);

  const displayLabel = selectedItem
    ? selectedItem.label
    : value || emptyOptionLabel || "";
  const compact = size === "compact";

  return (
    <Combobox
      items={groups}
      value={selectedItem}
      onValueChange={(next: PickerItem | null) => {
        if (next) onValueChange(next.value);
      }}
      isItemEqualToValue={(a: PickerItem, b: PickerItem) => a.value === b.value}
      itemToStringLabel={(item: PickerItem) => item.label}
      filter={filterModelItem}
      autoHighlight
      modal
      disabled={disabled}
    >
      <ComboboxTrigger
        id={id}
        aria-label={ariaLabel}
        disabled={disabled}
        className={cn(
          compact
            ? "h-7 min-w-[110px] rounded-md bg-background px-2 text-[11px] hover:bg-accent/50 dark:bg-background dark:hover:bg-accent/50"
            : "h-9",
          className
        )}
      >
        <span className="min-w-0 flex-1 truncate text-left">{displayLabel}</span>
        {!compact && selectedItem?.contextText && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {selectedItem.contextText}
          </span>
        )}
      </ComboboxTrigger>

      <ComboboxContent
        aria-label={ariaLabel}
        className="w-[max(var(--anchor-width),16rem)] sm:w-[max(var(--anchor-width),18rem)]"
      >
        <ComboboxInput placeholder="Search models…" />
        <ComboboxEmpty>No matches</ComboboxEmpty>
        <ComboboxList>
          {(group: PickerGroup) => (
            <ComboboxGroup key={group.key} items={group.items}>
              {group.value && <ComboboxLabel>{group.value}</ComboboxLabel>}
              <ComboboxCollection>
                {(item: PickerItem) => (
                  <ComboboxItem key={item.value} value={item}>
                    <span
                      className="min-w-0 flex-1 truncate"
                      title={item.label}
                    >
                      {item.label}
                    </span>
                    {item.contextText && (
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {item.contextText}
                      </span>
                    )}
                  </ComboboxItem>
                )}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
        <div className="flex shrink-0 gap-3 border-t border-border px-3 py-2 text-xs text-muted-foreground max-sm:hidden">
          <span>
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> Move
          </span>
          <span>
            <Kbd>↵</Kbd> Select
          </span>
          <span>
            <Kbd>Esc</Kbd> Close
          </span>
        </div>
      </ComboboxContent>
    </Combobox>
  );
}
