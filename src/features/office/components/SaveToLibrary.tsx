"use client";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useUiText } from "@/lib/i18n/ui-language";
import { documentName } from "@/lib/office/library-document";

export type LibraryTarget = { scope: "department"; departmentId: string } | { scope: "company" };
export type LibraryContextValue = {
  target?: LibraryTarget | null;
  departmentId?: string | null;
  scope: string;
  saved: Set<string>;
  inFlight: Map<string, Promise<string | null>>;
  open: () => void;
};

export function resolveLibraryTarget(context?: Pick<LibraryContextValue, "target" | "departmentId"> | null): LibraryTarget | null {
  if (!context) return null;
  if (context.target !== undefined) return context.target;
  return context.departmentId ? { scope: "department", departmentId: context.departmentId } : null;
}

export function libraryTargetKey(target: LibraryTarget): string {
  return target.scope === "company" ? "company" : `department:${target.departmentId}`;
}

function normalizeLibraryTarget(target: string | LibraryTarget): LibraryTarget {
  if (typeof target !== "string") return target;
  return target === "company" ? { scope: "company" } : { scope: "department", departmentId: target };
}

const deletionVersions = new Map<string, number>();

export function invalidateLibrary(target: string | LibraryTarget) {
  const resolved = normalizeLibraryTarget(target);
  const targetKey = libraryTargetKey(resolved);
  deletionVersions.set(targetKey, (deletionVersions.get(targetKey) || 0) + 1);
  window.dispatchEvent(new CustomEvent("claw3d:library-deleted", {
    detail: {
      target: resolved,
      targetKey,
      departmentId: resolved.scope === "department" ? resolved.departmentId : null,
    },
  }));
}

export const LibraryContext = createContext<LibraryContextValue | null>(null);

const MAX_LIBRARY_BYTES = 20 * 1024 * 1024;

export type SaveToLibraryProps = {
  name: string;
  content?: string | null;
  sourceUrl?: string | null;
  loadBytes?: (() => Promise<Blob | ArrayBuffer | Uint8Array>) | null;
};

async function toRawBlob(source: { content?: string | null; sourceUrl?: string | null; loadBytes?: (() => Promise<Blob | ArrayBuffer | Uint8Array>) | null }): Promise<Blob> {
  if (source.content !== undefined && source.content !== null) {
    return new Blob([source.content]);
  }
  if (source.loadBytes) {
    const loaded = await source.loadBytes();
    if (loaded instanceof Blob) return loaded;
    if (loaded instanceof ArrayBuffer) return new Blob([loaded], { type: "application/octet-stream" });
    const copy = new Uint8Array(loaded.byteLength);
    copy.set(loaded);
    return new Blob([copy], { type: "application/octet-stream" });
  }
  if (source.sourceUrl) {
    const response = await fetch(source.sourceUrl, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) {
      const failed = await response.json().catch(() => null);
      throw new Error(failed?.error || "Could not read file.");
    }
    const contentLength = response.headers?.get?.("content-length");
    if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_LIBRARY_BYTES) {
      throw new Error("File copy exceeds 20 MB.");
    }
    const buffer = await response.arrayBuffer();
    return new Blob([buffer], { type: "application/octet-stream" });
  }
  throw new Error("Preview snapshot is not available to save yet.");
}

export function SaveToLibrary({ name, content = null, sourceUrl = null, loadBytes = null }: SaveToLibraryProps) {
  const t = useUiText(), context = useContext(LibraryContext), [busy, setBusy] = useState(false), [saved, setSaved] = useState<string | null>(null), [alreadySaved, setAlreadySaved] = useState<string | null>(null), [error, setError] = useState<{ key: string; message: string } | null>(null);
  const pending = useRef(false), current = useRef("");
  const [fingerprint, setFingerprint] = useState<{ content: string; hash: string } | null>(null);
  const target = resolveLibraryTarget(context);
  const targetKey = target ? libraryTargetKey(target) : null;
  const hasText = content !== null;
  const hasBinarySource = !hasText && Boolean(sourceUrl || loadBytes);
  useEffect(() => {
    let cancelled = false;
    if (content !== null) {
      void crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)).then(value => {
        if (!cancelled) setFingerprint({ content, hash: Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, '0')).join('') });
      }).catch(() => { if (!cancelled) setFingerprint(null); });
    }
    return () => { cancelled = true; };
  }, [content]);
  const ready = hasText ? fingerprint?.content === content : hasBinarySource;
  const identity = hasText ? (ready ? fingerprint?.hash : null) : sourceUrl ? `url:${sourceUrl}` : loadBytes ? `loader:${name}` : null;
  const key = JSON.stringify([context?.scope, targetKey, name, identity]);
  useLayoutEffect(() => { current.current = key; }, [key]);
  useEffect(() => { const promise = context?.inFlight.get(key); if (!promise) return; let active = true; void promise.then(error => { if (active) { setBusy(false); if (error) setError({ key, message: error }); if (context?.saved.has(key)) setSaved(key); } }); return () => { active = false; }; }, [context, key]);
  useEffect(() => {
    const deleted = (event: Event) => {
      if (!targetKey) return;
      const detail = (event as CustomEvent<{ targetKey?: string; target?: LibraryTarget; departmentId?: string | null }>).detail;
      const eventKey = detail?.targetKey
        ?? (detail?.target ? libraryTargetKey(detail.target) : detail?.departmentId ? libraryTargetKey({ scope: "department", departmentId: detail.departmentId }) : null);
      if (eventKey === targetKey) {
        context?.saved.clear();
        setSaved(null);
        setAlreadySaved(null);
      }
    };
    window.addEventListener("claw3d:library-deleted", deleted);
    return () => window.removeEventListener("claw3d:library-deleted", deleted);
  }, [context, targetKey]);
  async function save() {
    if (!context || context.inFlight.has(key) || pending.current || !ready || !target || !targetKey) return;
    const version = key, deletionVersion = deletionVersions.get(targetKey) || 0;
    pending.current = true; setBusy(true); setError(null);
    let release!: (error: string | null) => void; let failure: string | null = null;
    const finished = new Promise<string | null>(resolve => { release = resolve; });
    context.inFlight.set(version, finished);
    try {
      const blob = content !== null ? new Blob([content]) : await toRawBlob({ sourceUrl, loadBytes });
      if (blob.size > MAX_LIBRARY_BYTES) throw new Error("File copy exceeds 20 MB.");
      const endpoint = target.scope === "company"
        ? "/api/office/company-library"
        : "/api/office/department-library/" + encodeURIComponent(target.departmentId);
      const uploadName = content !== null ? documentName(name, content) : name;
      const response = await fetch(endpoint + "?" + new URLSearchParams({ name: uploadName }), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
      const result = await response.json();
      if (!response.ok || !result.entry) throw new Error(result.error || 'Could not save document.');
      if ((deletionVersions.get(targetKey) || 0) !== deletionVersion) return;
      context.saved.add(version);
      if (current.current === version) { setSaved(version); setAlreadySaved(result.alreadySaved ? version : null); }
    } catch (e) {
      failure = e instanceof Error ? e.message : 'Could not save document.';
      if (current.current === version) setError({ key: version, message: failure });
    } finally {
      context.inFlight.delete(version); release(failure); pending.current = false; setBusy(false);
    }
  }
  const saveLabel = target?.scope === "company" ? "Save to Company Library" : "Save to Library";
  return target ? <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs">{(saved === key || context?.saved.has(key)) ? <><span>{t(alreadySaved === key ? 'Already saved' : 'Saved')}</span><button className="min-h-9 rounded border border-white/20 px-2" type="button" onClick={context?.open}>{t('Open Library')}</button></> : <button className="min-h-9 rounded border border-white/20 px-2" type="button" disabled={busy || context?.inFlight.has(key) || !ready} title={!ready ? t("Preview snapshot is not available to save yet.") : undefined} onClick={() => void save()}>{t(busy ? 'Saving…' : saveLabel)}</button>}{error?.key === key ? <span role="alert">{t(error.message)}</span> : null}</span> : null;
}
