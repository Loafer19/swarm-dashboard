import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronUp, Download, FileText, FileSpreadsheet, File, Image as ImageIcon, Flag } from "lucide-react";
import { api } from "../api.js";
import { CopyButton } from "./CopyButton.jsx";
import { Markdown } from "./Markdown.jsx";

export function fmtBytes(n) {
  const v = Number(n || 0);
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
  return (v / 1024 / 1024).toFixed(1) + " MB";
}

export function fmtArtifactDate(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/Kyiv", hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  } catch { return ""; }
}

function ArtifactIcon({ a }) {
  const p = { size: 14, strokeWidth: 1.75, className: "shrink-0" };
  if (a.type === "report" && a.virtual) return <Flag {...p} className="shrink-0 text-accent" />;
  if (a.kind === "image") return <ImageIcon {...p} />;
  if (a.kind === "csv" || /sheet|excel/.test(a.mime || "")) return <FileSpreadsheet {...p} />;
  if (["markdown", "text", "pdf"].includes(a.kind)) return <FileText {...p} />;
  return <File {...p} />;
}

function parseCsv(text, delim) {
  const rows = [];
  let row = [], cell = "", q = false;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.slice(0, 200);
}

function CsvPreview({ text, tsv }) {
  const first = String(text || "").split(/\r?\n/)[0] || "";
  const delim = tsv ? "\t" : (first.split(";").length > first.split(",").length ? ";" : ",");
  const rows = parseCsv(text, delim);
  if (!rows.length) return <div className="text-xs text-white/40">Empty file.</div>;
  const [head, ...body] = rows;
  return (
    <div className="overflow-auto scroll-thin max-h-[420px]" data-artifact-csv="1">
      <table className="text-[11px] mono border-collapse">
        <thead><tr>{head.map((c, i) => <th key={i} className="border border-white/10 px-2 py-1 text-left text-white/80">{c}</th>)}</tr></thead>
        <tbody>{body.map((r, ri) => <tr key={ri}>{r.map((c, ci) => <td key={ci} className="border border-white/10 px-2 py-1 text-white/70">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function ArtifactPreview({ a }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const previewable = a.kind === "image" || ["markdown", "csv", "text"].includes(a.kind);
  useEffect(() => {
    if (a.kind === "image") return;
    let cancelled = false;
    api("/api/artifacts/" + encodeURIComponent(a.id))
      .then((r) => { if (!cancelled) setData(r); })
      .catch((e) => { if (!cancelled) setErr(e.message || "failed"); });
    return () => { cancelled = true; };
  }, [a.id, a.kind]);
  if (!previewable) return <div className="text-xs text-white/40">No preview for this file type. Use Download.</div>;
  if (a.kind === "image") {
    return <img src={"/api/artifacts/" + encodeURIComponent(a.id) + "/download?inline=1"} alt={a.title || a.name} className="max-w-full max-h-[480px] rounded border border-white/10" data-artifact-image="1" />;
  }
  if (err) return <div className="text-xs text-red-300">{err}</div>;
  if (!data) return <div className="text-xs text-white/40">Loading…</div>;
  if (data.text == null) return <div className="text-xs text-white/40">No text preview. Use Download.</div>;
  if (a.kind === "csv" || /tab-separated/.test(a.mime || "")) return <CsvPreview text={data.text} tsv={/tab-separated/.test(a.mime || "")} />;
  if (a.kind === "markdown") return <div className="msn-result-body scroll-thin" data-artifact-md="1"><Markdown text={data.text} /></div>;
  return <pre className="mono text-[11px] whitespace-pre-wrap scroll-thin max-h-[420px] overflow-auto">{data.text}</pre>;
}

export function ArtifactRow({ a, onOpenMission, showMission = false }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(null);
  const dl = "/api/artifacts/" + encodeURIComponent(a.id) + "/download";
  useEffect(() => {
    if (a.type !== "report") return;
    let cancelled = false;
    api("/api/artifacts/" + encodeURIComponent(a.id)).then((r) => { if (!cancelled) setText(r.text || ""); }).catch(() => {});
    return () => { cancelled = true; };
  }, [a.id, a.type]);
  return (
    <div className="artifact-row py-2 border-t border-white/[0.06] first:border-t-0" data-artifact-id={a.id} data-artifact-type={a.type}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <button type="button" className="flex items-center gap-1.5 min-w-0 text-left text-xs text-white/90 hover:text-accent" onClick={() => setOpen((v) => !v)} aria-expanded={open} data-action="toggle-artifact">
          <ArtifactIcon a={a} />
          <span className="truncate font-medium">{a.title || a.name}</span>
          <span className={"mono text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded border " + (a.type === "report" ? "border-accent/40 text-accent" : "border-white/15 text-white/50")}>{a.type === "report" ? "Report" : "File"}</span>
          {open ? <ChevronUp size={12} className="shrink-0 opacity-60" /> : <ChevronDown size={12} className="shrink-0 opacity-60" />}
        </button>
        <div className="flex items-center gap-2 shrink-0 mono text-[10px] text-white/45">
          {showMission && (
            <button type="button" onClick={() => onOpenMission?.(a.missionId)} className="hover:text-white truncate max-w-[180px]" title={a.missionTitle}>Mission →</button>
          )}
          <span>{fmtBytes(a.size)}</span>
          <span>{fmtArtifactDate(a.createdAt)}</span>
          {a.type === "report" && text && <CopyButton value={text} label="Copy report" />}
          <a href={dl} download={a.name} className="inline-flex items-center gap-1 hover:text-white" data-action="download-artifact" title="Download">
            <Download size={12} /> <span className="hidden sm:inline">Download</span>
          </a>
        </div>
      </div>
      {a.summary && !open && <div className="text-[11px] text-white/50 mt-1 truncate pl-5">{a.summary}</div>}
      {open && (
        <div className="mt-2 pl-5 space-y-1" data-artifact-preview="1">
          <div className="mono text-[10px] text-white/40">{a.name} · {a.mime}{a.createdBy?.role ? " · by " + a.createdBy.role : ""}</div>
          <ArtifactPreview a={a} />
        </div>
      )}
    </div>
  );
}

export function ArtifactList({ artifacts, onOpenMission, showMission = false, empty = "No artifacts yet." }) {
  if (!artifacts?.length) return <div className="text-xs text-white/40">{empty}</div>;
  return <div data-artifact-list="1">{artifacts.map((a) => <ArtifactRow key={a.id} a={a} onOpenMission={onOpenMission} showMission={showMission} />)}</div>;
}
