import React, { useSyncExternalStore } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { themeStore } from "./theme.ts";

const modes = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

export function AppearanceControls() {
  const { mode } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);
  return (
    <fieldset className="appearance-controls">
      <legend>Appearance</legend>
      <div className="appearance-modes" role="group" aria-label="Color mode">
        {modes.map(({ value, label, icon: Icon }) => (
          <Button
            key={value}
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={mode === value}
            onClick={() => themeStore.setMode(value)}
          >
            <Icon size={15} aria-hidden="true" />
            {label}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}
