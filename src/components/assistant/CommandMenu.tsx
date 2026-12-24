"use client";

import { useEffect, useRef } from "react";
import { Slash } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PresetCommandDTO } from "./types";

export function CommandMenu({
  listboxId,
  commands,
  activeIndex,
  onHover,
  onSelect,
}: {
  listboxId: string;
  commands: PresetCommandDTO[];
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (command: PresetCommandDTO) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    listRef.current?.children[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <div
      onMouseDown={(e) => e.preventDefault()}
      className="absolute bottom-full left-0 right-0 z-30 mb-1 overflow-hidden rounded-lg border border-border bg-background shadow-lg"
    >
      <div className="flex items-center gap-1.5 border-b border-border bg-muted/40 px-2.5 py-1.5 text-[10.5px] text-muted-foreground">
        Preset commands
      </div>
      <ul
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label="Preset commands"
        className="max-h-64 overflow-y-auto py-1"
      >
        {commands.map((command, index) => {
          const active = index === activeIndex;
          return (
            <li
              key={command.id}
              id={`${listboxId}-option-${index}`}
              role="option"
              aria-selected={active}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(command);
              }}
              onMouseEnter={() => onHover(index)}
              className={cn(
                "flex cursor-pointer items-start gap-2 px-2.5 py-1.5 text-left text-xs",
                active ? "bg-primary/10 text-foreground" : "text-foreground/85"
              )}
            >
              <Slash
                size={12}
                className="mt-0.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium" title={command.name}>
                  {command.name}
                </span>
                <span className="mt-0.5 block truncate text-[10px] text-muted-foreground">
                  {command.prompt}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
