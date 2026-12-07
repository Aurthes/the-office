"use client";
import { useLayoutEffect, useRef, useState } from "react";
import { PanelRight } from "lucide-react";
import { useUiText } from "@/lib/i18n/ui-language";
import { workspaceViews, type WorkspaceTab } from "./SessionWorkspace";

export function WorkspaceMenu({ disabled, terminalAvailable, nativeViews, hasTaskProgress, onSelect }: {
  disabled?: boolean; terminalAvailable?: boolean; nativeViews?: boolean; hasTaskProgress: boolean;
  onSelect: (tab: WorkspaceTab) => void;
}) {
  const t = useUiText();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const views = workspaceViews(terminalAvailable, hasTaskProgress, nativeViews);
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const panel = menu.current;
      if (!panel) return;
      panel.style.translate = "0px";
      const bounds = panel.getBoundingClientRect();
      const offset = Math.max(8 - bounds.left, Math.min(0, window.innerWidth - 8 - bounds.right));
      panel.style.translate = `${offset}px`;
    };
    position();
    window.addEventListener("resize", position);
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", position); };
  }, [open]);
  if (disabled && open) setOpen(false);
  return <div className="session-actions relative" ref={root} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); close(); }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (!open) { if (!disabled) setOpen(true); return; }
    const items = Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }}>
    <button ref={trigger} type="button" aria-label={t("Workspace")} title={t("Workspace")} aria-haspopup="menu" aria-expanded={open}
      disabled={disabled} className="session-action-back session-workspace-toggle" onClick={() => setOpen(value => !value)}>
      <PanelRight size={15} className="shrink-0" aria-hidden="true" /><span>{t("Workspace")}</span>
    </button>
    {open ? <div ref={menu} role="menu" aria-label={t("Workspace views")} className="session-actions-popover session-actions-list">
      {views.map(([key, Icon, label]) => <button key={key} type="button" role="menuitem" className="session-action" onClick={() => { close(); onSelect(key); }}>
        <Icon size={15} aria-hidden="true" /><span className="session-action-label">{t(label)}</span>
      </button>)}
    </div> : null}
  </div>;
}
