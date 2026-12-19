import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { MarkdownView } from "./handbook-parts";

// Only replace a whole list of code/label pairs. Mixed notes keep their Markdown.
export function locationRows(source: string) {
  const rows = [];
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.trim().match(/^(\*\*)?([A-Z]{1,4}\d+(?:\/[A-Z]{1,4}\d+)*)(\*\*:|:\*\*|:)\s*([^*_[`]+)$/);
    if (!match || Boolean(match[1]) !== (match[3] !== ":")) return null;
    for (const code of match[2].split("/")) {
      rows.push({ code, label: match[4].trim() });
    }
  }
  return rows.length >= 3 ? rows : null;
}

type Rows = NonNullable<ReturnType<typeof locationRows>>;

export function LocationList({ rows, query = "", preview = false }: {
  rows: Rows;
  query?: string;
  preview?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  // The entry title or category may have matched part of a multi-word search.
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = rows.filter(({ code, label }) =>
    words.some((word) => `${code} ${label}`.toLowerCase().includes(word)));
  const exact = matches.filter(({ code }) => words.includes(code.toLowerCase()));
  const subset = exact.length ? exact : matches.length ? matches : rows;
  const visible = preview && !expanded ? subset : rows;
  return (
    <div className="handbook-locations">
      <dl className={visible.length > 3 ? "is-multicolumn" : undefined}>
        {visible.map(({ code, label }, index) => (
          <div key={`${code}-${index}`}>
            <dt>{code}</dt>
            <dd>{label}</dd>
          </div>
        ))}
      </dl>
      {preview && subset.length < rows.length ? (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : `Show all ${rows.length} locations`}
          <ChevronDown aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function NoteBody({ source, query }: { source: string; query?: string }) {
  const rows = locationRows(source);
  return rows
    ? <LocationList key={query} rows={rows} query={query} preview={query !== undefined} />
    : <MarkdownView source={source} />;
}
