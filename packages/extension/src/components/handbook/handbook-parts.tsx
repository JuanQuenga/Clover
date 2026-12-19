import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation } from "convex/react";
import {
  Check,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Laptop,
  Map,
  Barcode,
  ListChecks,
  MapPin,
  Navigation,
  Phone,
  Siren,
  StickyNote,
  TriangleAlert,
  X,
} from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import {
  addressLines,
  entryFields,
  fieldDisplayValue,
  mapsUrl,
  parseHandbookMarkdown,
  valueFormatOf,
  type HandbookEntry,
  type HandbookEntryId,
  type HandbookField,
  type HandbookStep,
  type Inline,
} from "@volt/handbook";
import { cn } from "../../lib/utils";
import "./handbook.css";
import "./handbook-directory.css";

const COPIED_MS = 1500;
const REVEAL_MS = 5 * 60_000;

export function CopyButton({
  getText,
  label = "Copy",
  subject,
  className,
}: {
  getText: () => string | Promise<string>;
  label?: string;
  subject?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(await getText());
      setState("copied");
    } catch {
      setState("failed");
    }
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), COPIED_MS);
  };

  const description = subject ? `Copy ${subject}` : label;
  const feedback = state === "failed" ? "Copy failed" : state === "copied" ? "Copied" : "";
  return (
    <button type="button" className={cn("handbook-button handbook-copy", className)} title={feedback || description} aria-label={description} onClick={() => void copy()}>
      {state === "copied" ? <Check aria-hidden="true" /> : state === "failed" ? <X aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span>{feedback || label}</span>
      <span className="sr-only" role="status">{feedback}</span>
    </button>
  );
}

/**
 * Fetches one secret entry's login on demand through the reveal mutation and
 * forgets it again after a short time.
 */
export function useHandbookSecret(id: HandbookEntryId) {
  const revealSecret = useMutation(api.handbook.revealSecret);
  // Tagged with the entry it belongs to, so a reused component never shows one
  // entry's login under another, even if a reveal resolves after switching.
  const [state, setState] = useState<{ id: HandbookEntryId; login: { username?: string; secret: string } } | null>(null);
  const revealed = state?.id === id ? state.login : null;
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  // Each reveal or hide starts a new request generation; only the latest reveal may show
  // a password, so a slow response can't re-show one after it was hidden.
  const generation = useRef(0);

  const fetchSecret = () => revealSecret({ id });
  const hide = () => {
    generation.current += 1;
    setState(null);
  };
  const reveal = async () => {
    const current = ++generation.current;
    const login = await fetchSecret();
    if (current !== generation.current) return;
    setState({ id, login });
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(hide, REVEAL_MS);
  };
  return {
    revealed,
    toggle: () => (revealed ? hide() : void reveal()),
    copySecret: async () => (await fetchSecret()).secret,
  };
}

/**
 * A login as two labeled rows: the username (shown, with Copy) and the password
 * (hidden until revealed, with Copy). The password only ever comes from the reveal
 * mutation.
 */
export function SecretFields({ entry }: { entry: HandbookEntry }) {
  const { revealed, toggle, copySecret } = useHandbookSecret(entry._id);
  return (
    <div className="handbook-fields">
      {entry.username ? (
        <div className="handbook-field-item">
          <span className="handbook-field-text">
            <span className="handbook-field-name">Username</span>
            <span className="handbook-field-value">{entry.username}</span>
          </span>
          <span className="handbook-row-actions"><CopyButton subject={`${entry.title} username`} getText={() => entry.username ?? ""} /></span>
        </div>
      ) : null}
      <div className="handbook-field-item">
        <span className="handbook-field-text">
          <span className="handbook-field-name">Password</span>
          <span className={cn("handbook-field-value", !revealed && "is-masked")}>{revealed ? revealed.secret : "••••••••"}</span>
        </span>
        <span className="handbook-row-actions">
          <button
            type="button"
            className="handbook-button is-icon"
            onClick={toggle}
            aria-label={revealed ? `Hide the ${entry.title} password` : `Reveal the ${entry.title} password`}
            title={revealed ? "Hide" : "Reveal"}
          >
            {revealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </button>
          <CopyButton subject={`${entry.title} password`} getText={copySecret} />
        </span>
      </div>
    </div>
  );
}

// Older handbooks may store logins as ordinary quick values. This only masks
// their list previews. Only secret entries use the reveal mutation.
function maskPreview(entry: HandbookEntry, field: HandbookField) {
  if (field.format !== "text") return false;
  const sensitive = /\b(?:passwords?|passcodes?|pins?|pass)\b/i;
  if (sensitive.test(field.label ?? "")) return true;
  if (/^(?:user(?:name)?|e-?mail)$/i.test(field.label?.trim() ?? "")) return false;
  return /^(?:logins?|passwords?|accounts?)$/i.test(entry.category.trim())
    || /\blogins?\b/i.test(entry.title) || sensitive.test(entry.title);
}

/** A value entry's values as labeled rows, each with Copy (and Open in Maps for addresses). */
export function ValueFields({ entry, preview }: { entry: HandbookEntry; preview?: boolean }) {
  return (
    <div className="handbook-fields">
      {entryFields(entry).map((field, index) => (
        <div key={index} className="handbook-field-item">
          <span className="handbook-field-text">
            {field.label ? <span className="handbook-field-name">{field.label}</span> : null}
            <FieldText field={field} masked={preview && maskPreview(entry, field)} className="handbook-field-value" />
          </span>
          <span className="handbook-row-actions"><FieldActions field={field} title={entry.title} /></span>
        </div>
      ))}
    </div>
  );
}

/** Labeled rows for a login or a multi-value entry. */
export function EntryFields({ entry, preview }: { entry: HandbookEntry; preview?: boolean }) {
  return entry.kind === "secret" ? <SecretFields entry={entry} /> : <ValueFields entry={entry} preview={preview} />;
}

export function EntryIcon({ entry }: { entry: HandbookEntry }) {
  const title = entry.title.toLowerCase();
  const format = valueFormatOf(entry);
  const [Icon, tone] = entry.kind === "secret" ? [KeyRound, "violet"]
    : entry.kind === "guide" ? [ListChecks, "blue"]
      : /\blocations?\b/.test(title) ? [Map, "green"]
      : /\b(computer|mac|laptop)\b/.test(title) ? [Laptop, "stone"]
      : /\baddress\b/.test(title) ? [MapPin, "sky"]
      : entry.kind === "note" ? [FileText, "amber"]
      : entry.fields?.some((field) => /sku|barcode/i.test(field.label ?? "")) ? [Barcode, "stone"]
      : /\blogin\b/.test(title) ? [KeyRound, "violet"]
        : /police|emergency/.test(title) ? [Siren, "red"]
          : format === "phone" || /phone|call|line/.test(title) ? [Phone, "green"]
            : format === "address" ? [MapPin, "sky"]
              : [StickyNote, "stone"];
  return (
    <span className={`handbook-icon is-${tone}`} aria-hidden="true">
      <Icon />
    </span>
  );
}

export function Keycaps({ keys }: { keys: string[] }) {
  return (
    <span className="handbook-keys">
      {keys.map((key, index) => (
        <span key={`${key}-${index}`} className="handbook-keys-item">
          {index > 0 ? <span aria-hidden="true">+</span> : null}
          <kbd className="handbook-key">{key}</kbd>
        </span>
      ))}
    </span>
  );
}

export function CommandBlock({ command }: { command: string }) {
  return (
    <div className="handbook-command">
      <code>{command}</code>
      <CopyButton getText={() => command} className="is-dark" />
    </div>
  );
}

export function GuideWarning({ children }: { children: ReactNode }) {
  return (
    <div className="handbook-warning" role="note">
      <TriangleAlert aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

export function StepDetails({ step }: { step: HandbookStep }) {
  return (
    <>
      <p className="handbook-step-text">{step.text}</p>
      {step.keys?.length ? <Keycaps keys={step.keys} /> : null}
      {step.command ? <CommandBlock command={step.command} /> : null}
      {step.tip ? <p className="handbook-step-tip">{step.tip}</p> : null}
    </>
  );
}

export function StepNumber({ index, state, onClick }: { index: number; state: "done" | "current" | "upcoming"; onClick?: () => void }) {
  const content = state === "done" ? <Check aria-hidden="true" /> : index + 1;
  return onClick ? (
    <button
      type="button"
      className={`handbook-step-number is-${state}`}
      onClick={onClick}
      aria-label={state === "done" ? `Mark step ${index + 1} not done` : `Mark step ${index + 1} done`}
    >
      {content}
    </button>
  ) : (
    <span className={`handbook-step-number is-${state}`}>{content}</span>
  );
}

export function VariantToggle({
  labels,
  value,
  onChange,
}: {
  labels: string[];
  value: number;
  onChange: (index: number) => void;
}) {
  if (labels.length < 2) return null;
  return (
    <div className="handbook-segmented" role="tablist" aria-label="Method">
      {labels.map((label, index) => (
        <button
          key={`${label}-${index}`}
          type="button"
          role="tab"
          aria-selected={index === value}
          className={cn(index === value && "is-active")}
          onClick={() => onChange(index)}
        >
          {label || `Method ${index + 1}`}
        </button>
      ))}
    </div>
  );
}

/** A value: an address on two lines (street, then city/state/ZIP); anything else wraps. */
export function FieldText({ field, className, masked }: { field: HandbookField; className?: string; masked?: boolean }) {
  if (masked) return <span className={cn(className, "is-masked")}>••••••••</span>;
  if (field.format === "address") {
    return (
      <span className={cn("handbook-value-text", className)}>
        {addressLines(field.value).map((line) => <span key={line} className="handbook-value-line">{line}</span>)}
      </span>
    );
  }
  return <span className={cn("handbook-value-text", className)}>{field.value}</span>;
}

/** Copy, plus "Open in Maps" for addresses. */
export function FieldActions({ field, title }: { field: HandbookField; title: string }) {
  return (
    <>
      {field.format === "address" ? (
        <a
          className="handbook-button is-icon"
          href={mapsUrl(fieldDisplayValue(field))}
          target="_blank"
          rel="noreferrer"
          aria-label="Open in Google Maps"
          title="Open in Google Maps"
        >
          <Navigation aria-hidden="true" />
        </a>
      ) : null}
      <CopyButton subject={field.label ? `${title} ${field.label}` : title} getText={() => fieldDisplayValue(field)} />
    </>
  );
}

/** A single-value entry's value. */
export function ValueText({ entry, className, preview }: { entry: HandbookEntry; className?: string; preview?: boolean }) {
  const [field] = entryFields(entry);
  return field ? <FieldText field={field} masked={preview && maskPreview(entry, field)} className={className} /> : null;
}

/** A single-value entry's actions. */
export function ValueActions({ entry }: { entry: HandbookEntry }) {
  const [field] = entryFields(entry);
  return field ? <FieldActions field={field} title={entry.title} /> : null;
}

function InlineNodes({ nodes }: { nodes: Inline[] }) {
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.type) {
          case "text": return <span key={index}>{node.text}</span>;
          case "code": return <code key={index} className="handbook-md-code">{node.text}</code>;
          case "bold": return <strong key={index}><InlineNodes nodes={node.children} /></strong>;
          case "italic": return <em key={index}><InlineNodes nodes={node.children} /></em>;
          case "link": return <a key={index} href={node.href} target="_blank" rel="noreferrer"><InlineNodes nodes={node.children} /></a>;
        }
      })}
    </>
  );
}

/** Renders a note's formatted content. Only the parsed subset is rendered; never raw HTML. */
export function MarkdownView({ source }: { source: string }) {
  return (
    <div className="handbook-md">
      {parseHandbookMarkdown(source).map((block, index) => {
        if (block.type === "heading") {
          const Heading = (["h2", "h3", "h4"] as const)[block.level - 1];
          return <Heading key={index}><InlineNodes nodes={block.children} /></Heading>;
        }
        if (block.type === "paragraph") {
          return (
            <p key={index}>
              {block.lines.map((line, lineIndex) => (
                <span key={lineIndex}>{lineIndex > 0 ? <br /> : null}<InlineNodes nodes={line} /></span>
              ))}
            </p>
          );
        }
        const List = block.ordered ? "ol" : "ul";
        return (
          <List key={index} className={cn(block.items.some((item) => item.checked !== undefined) && "is-checklist")}>
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex} className={cn(item.checked !== undefined && "is-check", item.checked && "is-checked")}>
                {item.checked !== undefined ? (
                  <span className="handbook-md-check" aria-label={item.checked ? "Done" : "Not done"}>
                    {item.checked ? <Check aria-hidden="true" /> : null}
                  </span>
                ) : null}
                <span><InlineNodes nodes={item.children} /></span>
              </li>
            ))}
          </List>
        );
      })}
    </div>
  );
}

/** The copy button covers the row. The chevron opens its details separately. */
export function QuickValueRow({ entry, onOpen }: { entry: HandbookEntry; onOpen: (id: HandbookEntryId) => void }) {
  return (
    <>
      <EntryIcon entry={entry} />
      <span className="handbook-row-text">
        <span className="handbook-row-label">{entry.title}</span>
        <ValueText preview entry={entry} className="handbook-row-value is-wrapping" />
        {entry.comment ? <span className="handbook-row-note">{entry.comment}</span> : null}
      </span>
      <span className="handbook-row-actions">
        <ValueActions entry={entry} />
        <button type="button" className="handbook-button is-icon" onClick={() => onOpen(entry._id)}
          title={`Open ${entry.title}`} aria-label={`Open ${entry.title}`}>
          <ChevronRight aria-hidden="true" />
        </button>
      </span>
    </>
  );
}
