"use client";

import { useUiText } from "@/lib/i18n/ui-language";

export function FastModeToggle({ checked, disabled, onChange }: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const t = useUiText();
  return <label className="col-span-full flex min-h-10 items-center gap-2 text-sm text-white">
    <input type="checkbox" className="size-4 accent-cyan-300" checked={checked} disabled={disabled}
      onChange={event => onChange(event.target.checked)} />
    Fast
    <span className="text-xs text-white/70">{t("Uses more quota")}</span>
  </label>;
}
