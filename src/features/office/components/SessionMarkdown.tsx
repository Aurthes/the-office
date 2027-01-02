"use client";
import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { createPortal } from "react-dom";
import { defaultUrlTransform, type Components } from "react-markdown";
import { ChatMarkdown } from "@/components/chat-markdown";
import type { SessionAsset } from "./SessionControls";
import { visibleUserText } from "@/lib/text/codex-visible-text";
import { useUiText } from "@/lib/i18n/ui-language";
import { SessionPreviewContext } from "./SessionPreviewContext";
import { SessionTaskContext } from "./SessionTaskContext";
import { markdownCodeComponents, MarkdownCodeBlock } from "@/components/markdown-code-block";
import { SaveToLibrary, LibraryContext, resolveLibraryTarget } from "./SaveToLibrary";
export { visibleUserText };

function AssetImage({ src, name, onOpen, fullSize = false, thumbnail = false }: { src: string; name: string; onOpen: () => void; fullSize?: boolean; thumbnail?: boolean }) {
  const t = useUiText();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  return <span className={thumbnail ? "inline-flex" : "my-3 block"}>
    {failed ? <button type="button" onClick={() => { setFailed(false); setRetry(value => value + 1); }} className="rounded-lg border border-white/15 p-3 text-xs text-amber-100">{t("Image failed to load. Click to retry · {name}", { name })}</button> : <button type="button" onClick={onOpen} className={thumbnail ? "session-image-thumbnail block cursor-zoom-in" : fullSize ? "block cursor-zoom-out" : "block max-w-full cursor-zoom-in"} title={fullSize ? t("Restore image") : t("Enlarge image")}>
      {/* Authenticated dynamic files cannot use the shared Next image cache. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src + (retry ? `${src.includes("?") ? "&" : "?"}retry=${retry}` : "")} alt={name} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className={fullSize ? "max-w-none" : "max-h-[65dvh] max-w-full rounded-lg object-contain"} />
    </button>}
  </span>;
}

export function SessionAssetPreview({ asset, onClose, embedded = false }: { asset: SessionAsset; onClose: () => void; embedded?: boolean }) {
  const t = useUiText();
  const library = useContext(LibraryContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const htmlFrame = useRef<HTMLIFrameElement>(null);
  const [markdown, setMarkdown] = useState<{ content: string; assets: SessionAsset[] } | null>(null);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const [error, setError] = useState("");
  const [htmlSnapshot, setHtmlSnapshot] = useState<string | null>(null);
  const [fullSize, setFullSize] = useState(false);
  const [htmlLoading, setHtmlLoading] = useState(true);
  const [htmlSlow, setHtmlSlow] = useState(false);
  const [htmlRetry, setHtmlRetry] = useState(0);
  useEffect(() => { if (embedded) return; const node = dialog.current; node?.showModal(); return () => node?.close(); }, [embedded]);
  useEffect(() => {
    if (asset.kind !== "html" || !htmlLoading) return;
    const timer = setTimeout(() => setHtmlSlow(true), 8000);
    return () => clearTimeout(timer);
  }, [asset.kind, htmlLoading, htmlRetry]);
  useEffect(() => {
    if (asset.kind !== "html" || asset.archived) return;
    const controller = new AbortController();
    let pending = false;
    let lastHtml: string | undefined;
    const refresh = async (event: MessageEvent) => {
      const frame = htmlFrame.current?.contentWindow;
      if (!frame || event.source !== frame || event.data !== "claw3d:session-asset-refresh") return;
      if (pending) return;
      pending = true;
      let html: string | undefined;
      try {
        // Fetch from the authenticated app, then relay only this signed file.
        // Background data updates never navigate or recreate the iframe.
        const response = await fetch(asset.url, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("Could not update preview. Retrying…");
        const content = await response.text();
        if (content !== lastHtml) html = content;
        lastHtml = content;
        if (!controller.signal.aborted) setError("");
      } catch {
        if (!controller.signal.aborted) setError("Could not update preview. Retrying…");
      } finally {
        pending = false;
        if (!controller.signal.aborted && frame === htmlFrame.current?.contentWindow) frame.postMessage({ type: "claw3d:session-asset-update", html }, "*");
      }
    };
    const snapshot = (event: MessageEvent) => { if (event.source === htmlFrame.current?.contentWindow && event.data?.type === 'claw3d:preview-snapshot' && typeof event.data.content === 'string' && event.data.content.length <= 20*1024*1024) setHtmlSnapshot(event.data.content); };
    window.addEventListener("message", snapshot);
    window.addEventListener("message", refresh);
    return () => { controller.abort(); window.removeEventListener("message", snapshot); window.removeEventListener("message", refresh); };
  }, [asset.kind, asset.url, asset.archived]);
  const retryHtml = () => { setHtmlSnapshot(null); setHtmlLoading(true); setHtmlSlow(false); setHtmlRetry(value => value + 1); };
  useEffect(() => {
    if (asset.kind !== "markdown") return;
    const controller = new AbortController();
    fetch(asset.url + (asset.url.includes("?") ? "&" : "?") + "format=json", { signal: controller.signal }).then(async response => {
      if (response.status === 415) {
        if (!controller.signal.aborted) setPreviewUnavailable(true);
        return;
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not read file");
      if (!controller.signal.aborted) setMarkdown(result);
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not read file"); });
    return () => controller.abort();
  }, [asset]);
  const downloadUrl = asset.url.replace(/\?preview=1$/, "");
  const content = <>
    <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-white/15 px-4 py-2">
      <button type="button" onClick={onClose} className="min-h-11 shrink-0 rounded-lg px-3 text-sm text-cyan-100 hover:bg-white/10">{t(embedded ? "Back to files" : "← Back to chat")}</button>
      <span className="min-w-0 flex-1 truncate text-sm">{asset.name}</span>
      {asset.kind === "html" ? <a href={asset.url} target="_blank" rel="noopener noreferrer" onClick={onClose} className="shrink-0 rounded-lg px-2 py-3 text-xs text-cyan-100">{t("Open separately ↗")}</a> : null}
      {!asset.archived && <SaveToLibrary name={asset.name} content={asset.kind === 'markdown' ? markdown?.content ?? null : asset.kind === 'html' ? htmlSnapshot : null} sourceUrl={asset.kind === 'image' || asset.kind === 'file' ? asset.url : null} />}
      <a href={downloadUrl} download={asset.name} className="shrink-0 rounded-lg px-3 py-3 text-xs text-white/60">{t("Download")}</a>
    </header>
    {asset.kind === "html" ? <div className="relative min-h-0 flex-1">
      <iframe ref={htmlFrame} key={htmlRetry} src={asset.url + (asset.url.includes("?") ? "&" : "?") + ("preview=1" + (resolveLibraryTarget(library) ? "&snapshot=1" : ""))} title={asset.name} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={() => { setHtmlLoading(false); htmlFrame.current?.contentWindow?.postMessage("claw3d:snapshot-request", "*"); }} className="h-full w-full border-0 bg-[#111923]" />
      {error ? <p role="alert" className="absolute bottom-2 left-2 right-2 rounded bg-[#111923] px-3 py-2 text-xs text-amber-100">{t(error)}</p> : null}
      {htmlLoading ? <div className="absolute inset-0 flex items-center justify-center bg-[#111923] px-6 text-center">
        <div className="max-w-sm space-y-3">
          {htmlLoading ? <span aria-hidden="true" className="mx-auto block h-6 w-6 animate-spin rounded-full border-2 border-cyan-100/20 border-t-cyan-100" /> : null}
          <p role="status" className="text-sm text-cyan-50">{htmlSlow ? t("Preview is still loading. You can keep waiting.") : t("Loading HTML preview…")}</p>
          <p className="text-xs leading-5 text-white/55">{t("Large 3D previews may take a few seconds to open for the first time.")}</p>
          {htmlSlow ? <div className="flex justify-center gap-3"><button onClick={retryHtml} className="min-h-10 rounded-lg border border-white/20 px-4 text-xs">{t("Reload")}</button><a href={asset.url} target="_blank" rel="noopener noreferrer" onClick={onClose} className="min-h-10 rounded-lg bg-cyan-950 px-4 py-3 text-xs text-cyan-100">{t("Open separately ↗")}</a></div> : null}
        </div>
      </div> : null}
    </div> : <div className="min-h-0 flex-1 overflow-auto p-4 md:p-8">
      {asset.kind === "image" ? <div className={fullSize ? "min-w-max" : "flex min-h-full items-center justify-center"}><AssetImage src={asset.url} name={asset.name} fullSize={fullSize} onOpen={() => setFullSize(value => !value)} /></div>
        : asset.kind === "file" || previewUnavailable ? <p className="text-sm text-white/60">{t("Download this file to open it.")}</p>
        : error ? <p role="alert" className="text-amber-100">{t(error)}</p> : markdown ? <div className="mx-auto max-w-4xl">{asset.plainText ? <pre className="whitespace-pre-wrap break-words">{markdown.content}</pre> : <SessionMarkdown content={markdown.content} assets={markdown.assets} />}</div> : <p role="status">{t("Reading file…")}</p>}
    </div>}
  </>;
  return embedded ? <section aria-label={t("Preview {0}", { "0": asset.name })} className="flex min-h-0 flex-1 flex-col overflow-hidden">{content}</section> : createPortal(<dialog ref={dialog} aria-label={t("Preview {0}", { "0": asset.name })} onCancel={event => { event.preventDefault(); onClose(); }} className="fixed inset-0 m-0 flex h-dvh max-h-none w-full max-w-none flex-col overflow-hidden border-0 bg-[#111923] p-0 text-white backdrop:bg-black/70 md:inset-4 md:h-[calc(100dvh-2rem)] md:w-[calc(100vw-2rem)] md:rounded-xl md:border md:border-white/15">{content}</dialog>, document.body);
}

const NO_ASSETS: SessionAsset[] = [];
const taskLink = /^task:\/\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
export const SessionMarkdown = memo(function SessionMarkdown({ content, assets = NO_ASSETS, user = false, onRunShell }: { onRunShell?: (command: string) => void; content: string; assets?: SessionAsset[]; user?: boolean }) {
  const t = useUiText();
  const [preview, setPreview] = useState<SessionAsset | null>(null);
  const [expanded, setExpanded] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const textId = useId();
  const sidePreview = useContext(SessionPreviewContext);
  const openTask = useContext(SessionTaskContext);
  const openPreview = useCallback((asset: SessionAsset) => {
    if (sidePreview) sidePreview(asset); else setPreview(asset);
  }, [sidePreview]);
  const find = useCallback((source: string) => assets.find(asset => asset.source === source || asset.url === source), [assets]);
  const transform = useCallback((url: string) => taskLink.test(url) ? url : find(url)?.url || defaultUrlTransform(url), [find]);
  const components = useMemo<Components>(() => ({
        ...markdownCodeComponents,
        ...(onRunShell ? { pre: (props => <MarkdownCodeBlock {...props} onRunShell={onRunShell} />) as Components["pre"] } : {}),
        a: ({ href, children }) => {
          const taskId = href?.match(taskLink)?.[1];
          if (taskId) return <button type="button" disabled={!openTask} onClick={() => openTask?.(taskId)} className="text-sky-200 underline disabled:text-white/50" title={t("Open task details")}>{children}</button>;
          const asset = href ? find(href) : undefined;
          return asset ? <a href={asset.url} onClick={event => { event.preventDefault(); openPreview(asset); }} title={t("Preview {0}", { "0": asset.name })}>{children} <span className="text-[10px] opacity-60">{t("↗ Preview")}</span></a>
            : <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
        },
        img: ({ src, alt }) => {
          const source = typeof src === "string" ? src : "", asset = find(source);
          return asset ? <AssetImage key={asset.url} src={asset.url} name={alt || asset.name} onOpen={() => openPreview(asset)} />
            : source && /^https?:\/\//.test(source) ? <AssetImage src={source} name={alt || t("Image")} onOpen={() => openPreview({ source, url: source, name: alt || "Image", kind: "image" })} /> : <span className="text-xs text-white/50">{alt || t("Image")}{t(" (preview unavailable; reload the session)")}</span>;
        },
  }), [find, t, openPreview, openTask, onRunShell]);
  const text = user ? visibleUserText(content) : content;
  const collapsible = user && (text.length > 400 || text.split("\n", 9).length > 8);
  const excerpt = collapsible && !expanded ? text.trimStart().slice(0, 180).split(/\r?\n/, 4).join("\n").trimEnd() + "…" : text;
  const toggleExpanded = () => {
    setExpanded(value => !value);
    if (expanded) requestAnimationFrame(() => textRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" }));
  };
  const attachments = assets.filter(asset => asset.inline || asset.attached).map(asset => asset.kind === "image" ? <AssetImage key={asset.url} src={asset.url} name={asset.name} thumbnail={user} onOpen={() => openPreview(asset)} /> : asset.kind === "file" ? <span key={asset.url} className="my-2 inline-flex flex-wrap items-center gap-2 rounded-lg border border-white/15 px-3 py-2 text-sm text-cyan-100"><button type="button" onClick={() => openPreview(asset)} className="text-left underline">{asset.name}</button><a href={asset.url} download={asset.name} className="text-xs text-white/75 underline">{t("↓ Download")}</a>{!asset.archived && <SaveToLibrary name={asset.name} sourceUrl={asset.url} />}</span> : <button key={asset.url} type="button" onClick={() => openPreview(asset)} className="my-2 rounded-lg border border-white/15 px-3 py-2 text-sm text-cyan-100">{asset.name}{t("↗ Preview")}</button>);
  return <>
    {user && attachments.length ? <div className="session-user-attachments flex flex-wrap justify-end gap-2">{attachments}</div> : null}
    {(!user || text.trim()) ? <div ref={textRef} className={user ? `session-user-text${collapsible ? " session-user-text--collapsible" : ""}` : undefined}>
    <div id={textId} className="agent-markdown min-w-0 break-words text-base leading-relaxed [&_a]:text-sky-200 [&_a]:underline [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
      <ChatMarkdown urlTransform={transform} components={components}>{excerpt}</ChatMarkdown>
    </div>
    {collapsible ? <button type="button" className="session-message-toggle" aria-expanded={expanded} aria-controls={textId}
      aria-label={t(expanded ? "Collapse message" : "Expand message")} onClick={toggleExpanded}>
      {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
      {t(expanded ? "Show less" : "Show more")}
    </button> : null}
    </div> : null}
    {!user ? attachments : null}
    {preview ? <SessionAssetPreview key={preview.url} asset={preview} onClose={() => setPreview(null)} /> : null}
  </>;
});
