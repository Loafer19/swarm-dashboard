import React from "react";

// Minimal, safe Markdown renderer: builds React elements only (never innerHTML),
// so raw HTML in agent output is shown as plain text. Supports headings, lists,
// fenced code, blockquotes, tables, hr, bold/italic/inline code and http(s) links.

function safeHref(url) {
  const u = String(url || "").trim();
  return /^https?:\/\//i.test(u) ? u : null;
}

function inline(text, keyPrefix = "i") {
  const out = [];
  const re = /(\x60[^\x60]+\x60)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  let k = 0;
  let m;
  const s = String(text || "");
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const tok = m[0];
    const key = keyPrefix + "-" + k++;
    if (m[1]) out.push(<code key={key} className="md-code">{tok.slice(1, -1)}</code>);
    else if (m[2] || m[3]) out.push(<strong key={key}>{inline(tok.slice(2, -2), key)}</strong>);
    else if (m[4]) out.push(<em key={key}>{tok.slice(1, -1)}</em>);
    else if (m[5]) {
      const mm = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      const href = safeHref(mm[2]);
      out.push(href ? <a key={key} href={href} target="_blank" rel="noopener noreferrer">{mm[1]}</a> : mm[1]);
    } else if (m[6]) {
      out.push(<a key={key} href={tok} target="_blank" rel="noopener noreferrer">{tok}</a>);
    }
    last = m.index + tok.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

function isTableSep(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}
const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function Markdown({ text, className = "" }) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^\s*\x60\x60\x60\s*([\w-]*)\s*$/);
    if (fence) {
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*\x60\x60\x60\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++;
      blocks.push(<pre key={key++} className="md-pre scroll-thin mono"><code>{buf.join("\n")}</code></pre>);
      continue;
    }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) {
      const Tag = "h" + Math.min(6, h[1].length + 2);
      blocks.push(<Tag key={key++} className={"md-h md-h" + h[1].length}>{inline(h[2], "h" + key)}</Tag>);
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { blocks.push(<hr key={key++} className="md-hr" />); i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      blocks.push(
        <div key={key++} className="md-table-wrap scroll-thin">
          <table className="md-table">
            <thead><tr>{head.map((c, j) => <th key={j}>{inline(c, "th" + j)}</th>)}</tr></thead>
            <tbody>{rows.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c, "td" + ri + "-" + j)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push(<blockquote key={key++} className="md-quote"><Markdown text={buf.join("\n")} /></blockquote>);
      continue;
    }
    const li = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      const ordered = /\d/.test(li[1]);
      const items = [];
      while (i < lines.length) {
        const mm = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
        if (!mm || /\d/.test(mm[1]) !== ordered) break;
        let content = mm[2];
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) content += "\n" + lines[i++].trim();
        items.push(content);
      }
      const List = ordered ? "ol" : "ul";
      blocks.push(<List key={key++} className={ordered ? "md-ol" : "md-ul"}>{items.map((c, j) => <li key={j}>{c.split("\n").map((p, q) => <React.Fragment key={q}>{q ? <br /> : null}{inline(p, "li" + j + "-" + q)}</React.Fragment>)}</li>)}</List>);
      continue;
    }
    const buf = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !/^\s*(#{1,6}\s|\x60\x60\x60|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])) buf.push(lines[i++].trim());
    blocks.push(<p key={key++} className="md-p">{buf.map((p, q) => <React.Fragment key={q}>{q ? <br /> : null}{inline(p, "p" + q)}</React.Fragment>)}</p>);
  }
  return <div className={"md " + className}>{blocks}</div>;
}
