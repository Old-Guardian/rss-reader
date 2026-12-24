import {
  BookOpen,
  Bot,
  Briefcase,
  Code,
  Compass,
  Globe,
  GraduationCap,
  Languages,
  Lightbulb,
  Microscope,
  Newspaper,
  PenLine,
  Scale,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { READING_ASSISTANT_ICON, type AgentIconKey } from "@/lib/ai/agents-shared";

export const AGENT_ICON_LABELS: Record<AgentIconKey, string> = {
  bot: "Robot",
  "book-open": "Open book",
  newspaper: "Newspaper",
  sparkles: "Sparkles",
  globe: "Globe",
  microscope: "Microscope",
  scale: "Scales",
  code: "Code",
  terminal: "Terminal",
  languages: "Languages",
  "pen-line": "Pen",
  "graduation-cap": "Graduation cap",
  lightbulb: "Lightbulb",
  compass: "Compass",
  wrench: "Wrench",
  briefcase: "Briefcase",
};

export const AGENT_ICON_COMPONENTS: Record<AgentIconKey, LucideIcon> = {
  bot: Bot,
  "book-open": BookOpen,
  newspaper: Newspaper,
  sparkles: Sparkles,
  globe: Globe,
  microscope: Microscope,
  scale: Scale,
  code: Code,
  terminal: Terminal,
  languages: Languages,
  "pen-line": PenLine,
  "graduation-cap": GraduationCap,
  lightbulb: Lightbulb,
  compass: Compass,
  wrench: Wrench,
  briefcase: Briefcase,
};

export function AgentIcon({
  name,
  size = 15,
  className,
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const Icon =
    AGENT_ICON_COMPONENTS[name as AgentIconKey] ??
    AGENT_ICON_COMPONENTS[
      READING_ASSISTANT_ICON as AgentIconKey
    ];
  return <Icon size={size} className={className} aria-hidden />;
}
