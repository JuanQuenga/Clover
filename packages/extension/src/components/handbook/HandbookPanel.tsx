import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation } from "convex/react";
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink, LogIn, Search, Sparkles } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import {
  filterHandbook,
  formatHandbookUpdated,
  groupHandbook,
  guideSummary,
  hasFieldRows,
  noteSummary,
  type HandbookEntry,
  type HandbookEntryId,
} from "@volt/handbook";
import { HANDBOOK_OPEN_ENTRY_KEY, HANDBOOK_PAGE_PATH } from "../../domain/handbook";
import { useHandbookCategoryOrder, useHandbookEntries } from "../../hooks/useHandbookEntries";
import { cn } from "../../lib/utils";
import { SidepanelSignInCard, useSidepanelSignIn, useSidepanelSignedIn } from "../access/ExtensionAccess";
import { NoteBody } from "./LocationList";
import SidepanelLayout from "../sidepanel/SidepanelLayout";
import {
  EntryFields,
  QuickValueRow,
  EntryIcon,
  GuideWarning,
  StepDetails,
  StepNumber,
  ValueActions,
  ValueText,
  VariantToggle,
} from "./handbook-parts";

// A request older than this was left behind by a panel that never opened.
const OPEN_REQUEST_TTL_MS = 60_000;

function openFullHandbook() {
  void chrome.tabs.create({ url: chrome.runtime.getURL(HANDBOOK_PAGE_PATH), active: true });
}

export default function HandbookPanel(_props: { onClose?: () => void }) {
  const signedIn = useSidepanelSignedIn();
  const { signInOpen, openSignIn } = useSidepanelSignIn();
  if (signedIn === false) {
    return signInOpen ? <SidepanelSignInCard /> : (
      <div className="sidepanel-gutter pb-4">
        <HandbookNotice
          icon={<LogIn />}
          title="Sign in to see the handbook"
          copy="Store info, logins, and setup guides are saved to your Clover account."
          action={{ label: "Sign in to Clover", onClick: openSignIn }}
        />
      </div>
    );
  }
  return <HandbookReader />;
}

function HandbookReader() {
  const [query, setQuery] = useState("");
  const entriesState = useHandbookEntries();
  const [openId, setOpenId] = useState<HandbookEntryId | null>(null);

  // The Command Menu and New Tab ask for a guide by writing its id before opening the panel.
  useEffect(() => {
    const consume = (request: unknown) => {
      if (!request || typeof request !== "object") return;
      const { id, requestedAt } = request as { id?: unknown; requestedAt?: unknown };
      if (typeof id !== "string" || typeof requestedAt !== "number") return;
      void chrome.storage.local.remove(HANDBOOK_OPEN_ENTRY_KEY);
      if (Date.now() - requestedAt < OPEN_REQUEST_TTL_MS) setOpenId(id as HandbookEntryId);
    };
    void chrome.storage.local.get(HANDBOOK_OPEN_ENTRY_KEY).then((stored) => consume(stored[HANDBOOK_OPEN_ENTRY_KEY]));
    const listener: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === "local" && changes[HANDBOOK_OPEN_ENTRY_KEY]?.newValue) consume(changes[HANDBOOK_OPEN_ENTRY_KEY].newValue);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, []);

  if (entriesState.status === "error") {
    return (
      <div className="sidepanel-gutter pb-4">
        <HandbookNotice icon={<BookOpen />} title="Couldn't load the handbook" copy={entriesState.error.message} />
      </div>
    );
  }
  if (entriesState.status === "pending") {
    return (
      <div className="sidepanel-gutter flex flex-col gap-3 pb-4" aria-busy="true">
        <div className="volt-skeleton h-10 rounded-xl" />
        <div className="volt-skeleton h-32 rounded-2xl" />
        <div className="volt-skeleton h-24 rounded-2xl" />
      </div>
    );
  }

  const openEntry = entriesState.data.find((entry) => entry._id === openId);
  if (openEntry?.kind === "guide") return <GuideView key={openEntry._id} entry={openEntry} onBack={() => setOpenId(null)} />;
  if (openEntry) return <EntryView key={openEntry._id} entry={openEntry} onBack={() => setOpenId(null)} />;
  return <HandbookList query={query} setQuery={setQuery} entries={entriesState.data} onOpen={setOpenId} />;
}

function HandbookList({ entries, onOpen, query, setQuery }: { query: string; setQuery: (value: string) => void; entries: HandbookEntry[]; onOpen: (id: HandbookEntryId) => void }) {
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.closest("[data-radix-scroll-area-viewport]")?.scrollTo({ top: 0 });
  }, [query]);
  const addStarterEntries = useMutation(api.handbook.addStarterEntries);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const categoryOrder = useHandbookCategoryOrder();
  const groups = useMemo(() => groupHandbook(filterHandbook(entries, query, { kind: "all" }), categoryOrder), [entries, query, categoryOrder]);

  const addStarters = async () => {
    setAdding(true);
    try {
      await addStarterEntries({});
    } finally {
      setAdding(false);
    }
  };

  if (!entries.length) {
    return (
      <div className="sidepanel-gutter pb-4">
        <HandbookNotice
          icon={<BookOpen />}
          title="Your handbook is empty"
          copy="Add the default setup guides in one click. Store phone, address, and logins are filled in on the full handbook page."
          action={{ label: adding ? "Adding…" : "Add starter entries", onClick: () => void addStarters(), icon: <Sparkles />, disabled: adding }}
          secondary={{ label: "Open full handbook", onClick: openFullHandbook }}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="handbook-tools">
        <label className="handbook-search">
          <Search aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search handbook"
            aria-label="Search the handbook"
          />
          <kbd className="handbook-kbd">/</kbd>
        </label>
        <button type="button" className="handbook-button" onClick={openFullHandbook} aria-label="Open full handbook" title="Open full handbook">
          <ExternalLink aria-hidden="true" />
        </button>
      </div>
      <SidepanelLayout className="handbook-scroll min-h-0 flex-1 bg-transparent">
        <div ref={listRef} className="handbook-panel handbook-directory">
          {groups.length ? groups.map((group) => (
            <section key={group.key} className={cn("handbook-section", group.key === "pinned" && "is-pinned")}>
              <h2 className="handbook-section-title">{group.title}</h2>
              <div className="handbook-card">
                {group.entries.map((entry) => (
                  <EntryRow query={query} key={entry._id} entry={entry} onOpen={onOpen} />
                ))}
              </div>
            </section>
          )) : (
            <p className="handbook-empty-search">No entries match “{query}”.</p>
          )}
        </div>
      </SidepanelLayout>
    </div>
  );
}

function EntryRow({ entry, onOpen, query }: { query: string; entry: HandbookEntry; onOpen: (id: HandbookEntryId) => void }) {
  // A note marked "show in list" is read right here; its title still opens it on its own.
  if (entry.kind === "note" && entry.showInList) {
    return (
      <div className="handbook-inline-page">
        <button type="button" className="handbook-row is-guide" onClick={() => onOpen(entry._id)}>
          <EntryIcon entry={entry} />
          <span className="handbook-row-text"><span className="handbook-row-value">{entry.title}</span></span>
          <ChevronRight className="handbook-row-chevron" aria-hidden="true" />
        </button>
        <NoteBody source={entry.body ?? ""} query={query} />
      </div>
    );
  }
  if (entry.kind === "guide" || entry.kind === "note") {
    return (
      <button type="button" className="handbook-row is-guide" onClick={() => onOpen(entry._id)}>
        <EntryIcon entry={entry} />
        <span className="handbook-row-text">
          <span className="handbook-row-value">{entry.title}</span>
          <span className="handbook-row-label">{entry.kind === "guide" ? guideSummary(entry) : noteSummary(entry)}</span>
        </span>
        <ChevronRight className="handbook-row-chevron" aria-hidden="true" />
      </button>
    );
  }
  if (!hasFieldRows(entry)) {
    return <div className="handbook-row"><QuickValueRow entry={entry} onOpen={onOpen} /></div>;
  }
  return (
    <div className="handbook-row is-fields">
      <EntryIcon entry={entry} />
      <div className="handbook-row-text">
        <button type="button" className="handbook-row-title handbook-row-value" onClick={() => onOpen(entry._id)}
          aria-label={`Open ${entry.title}`}>
          <span className="handbook-row-label-text">{entry.title}</span>
        </button>
        {entry.comment ? <span className="handbook-row-note">{entry.comment}</span> : null}
        <EntryFields preview entry={entry} />
      </div>
    </div>
  );
}

/** One entry on its own: its values, comment, or a note's content. */
function EntryView({ entry, onBack }: { entry: HandbookEntry; onBack: () => void }) {
  return (
    <SidepanelLayout className="handbook-scroll bg-transparent">
      <div className="handbook-panel">
        <button type="button" className="handbook-back" onClick={onBack}>
          <ChevronLeft aria-hidden="true" />
          {entry.category}
        </button>
        <div>
          <h2 className="handbook-guide-title">{entry.title}</h2>
          <p className="handbook-meta">{formatHandbookUpdated(entry)}</p>
          {entry.comment ? <p className="handbook-entry-note">{entry.comment}</p> : null}
        </div>
        {hasFieldRows(entry) ? (
          <div className="mobile-scanner-card handbook-card handbook-fields-card"><EntryFields entry={entry} /></div>
        ) : entry.kind === "value" ? (
          <div className="mobile-scanner-card handbook-card">
            <div className="handbook-row">
              <span className="handbook-row-text"><ValueText entry={entry} className="handbook-row-value is-large is-wrapping" /></span>
              <span className="handbook-row-actions"><ValueActions entry={entry} /></span>
            </div>
          </div>
        ) : null}
        {entry.kind === "note" ? (
          <div className="mobile-scanner-card handbook-card handbook-page-body"><NoteBody source={entry.body ?? ""} /></div>
        ) : entry.body ? (
          // Notes left on a quick value or login that were too long to fold into its comment.
          <section className="handbook-section">
            <h3 className="handbook-section-title">Older text</h3>
            <div className="mobile-scanner-card handbook-card handbook-notes">{entry.body}</div>
          </section>
        ) : null}
      </div>
    </SidepanelLayout>
  );
}

function GuideView({ entry, onBack }: { entry: HandbookEntry; onBack: () => void }) {
  const variants = entry.variants ?? [];
  const [variantIndex, setVariantIndex] = useState(0);
  const [done, setDone] = useState<Set<number>>(new Set());
  const variant = variants[variantIndex] ?? variants[0];
  const steps = variant?.steps ?? [];
  const current = steps.findIndex((_, index) => !done.has(index));
  const finished = current === -1;

  const toggleStep = (index: number) => setDone((previous) => {
    const next = new Set(previous);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    return next;
  });
  const back = () => {
    if (!done.size) return onBack();
    setDone((previous) => {
      const next = new Set(previous);
      next.delete(Math.max(...next));
      return next;
    });
  };

  return (
    <SidepanelLayout className="handbook-scroll bg-transparent">
      <div className="handbook-panel">
        <button type="button" className="handbook-back" onClick={onBack}>
          <ChevronLeft aria-hidden="true" />
          {entry.category}
        </button>
        <div>
          <h2 className="handbook-guide-title">{entry.title}</h2>
          <p className="handbook-meta">{formatHandbookUpdated(entry)}</p>
          {entry.body ? <p className="handbook-guide-body">{entry.body}</p> : null}
        </div>
        <VariantToggle
          labels={variants.map((item) => item.label)}
          value={variantIndex}
          onChange={(index) => { setVariantIndex(index); setDone(new Set()); }}
        />
        <div
          className="handbook-progress"
          role="progressbar"
          aria-label="Steps done"
          aria-valuemin={0}
          aria-valuemax={steps.length}
          aria-valuenow={done.size}
        >
          <span style={{ width: `${steps.length ? (done.size / steps.length) * 100 : 0}%` }} />
        </div>

        <ol className="mobile-scanner-card handbook-card handbook-steps">
          {steps.map((step, index) => {
            const state = done.has(index) ? "done" : index === current ? "current" : "upcoming";
            return (
              <li key={index} className={`handbook-step is-${state}`}>
                <StepNumber index={index} state={state} onClick={() => toggleStep(index)} />
                <div className="handbook-step-body">
                  <StepDetails step={step} />
                </div>
              </li>
            );
          })}
        </ol>

        {variant?.warning ? <GuideWarning>{variant.warning}</GuideWarning> : null}

        <div className="handbook-guide-actions">
          <button type="button" className="handbook-button is-wide" onClick={back}>Back</button>
          <button
            type="button"
            className="handbook-button is-primary is-wide"
            onClick={() => (finished ? onBack() : toggleStep(current))}
          >
            {finished ? "Finish" : current === steps.length - 1 ? "Done" : "Done, next step"}
          </button>
        </div>
      </div>
    </SidepanelLayout>
  );
}

function HandbookNotice({
  icon,
  title,
  copy,
  action,
  secondary,
}: {
  icon: ReactNode;
  title: string;
  copy: string;
  action?: { label: string; onClick: () => void; icon?: ReactNode; disabled?: boolean };
  secondary?: { label: string; onClick: () => void };
}) {
  return (
    <div className="space-y-3">
      <div className="mobile-scanner-card sidepanel-empty-history flex flex-col items-center border-dashed px-4 py-9 text-center">
        <div className="mobile-scanner-icon mb-3 flex h-12 w-12 items-center justify-center rounded-full text-stone-400 dark:text-stone-500 [&>svg]:h-5 [&>svg]:w-5">
          {icon}
        </div>
        <p className="text-sm font-semibold text-stone-700 dark:text-stone-200">{title}</p>
        <p className="mt-1 max-w-[260px] text-xs text-stone-500 dark:text-stone-400">{copy}</p>
      </div>
      {action ? (
        <button
          type="button"
          onClick={action.onClick}
          disabled={action.disabled}
          className="handbook-button is-primary handbook-footer-action"
        >
          {action.icon ?? null}
          {action.label}
        </button>
      ) : null}
      {secondary ? (
        <button type="button" onClick={secondary.onClick} className="top-offers-secondary-action handbook-footer-action">
          <ExternalLink aria-hidden="true" />
          {secondary.label}
        </button>
      ) : null}
    </div>
  );
}
