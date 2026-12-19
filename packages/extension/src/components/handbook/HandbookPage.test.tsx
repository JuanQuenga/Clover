import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { draftFor, type HandbookEntry } from "@volt/handbook";
import HandbookPage from "./HandbookPage";
import HandbookPanel from "./HandbookPanel";
import { HandbookEditor } from "./HandbookEditor";

const state = vi.hoisted(() => ({ entries: [] as HandbookEntry[] }));
vi.mock("convex/react", () => ({ useMutation: () => vi.fn() }));
vi.mock("../../hooks/useHandbookEntries", () => ({
  useHandbookEntries: () => ({ status: "ready", data: state.entries }),
  useHandbookCategoryOrder: () => [],
}));
vi.mock("../access/ExtensionAccess", () => ({
  useSidepanelSignedIn: () => true,
  useSidepanelSignIn: () => ({ signInOpen: false, openSignIn: vi.fn() }),
  ExtensionAccountControl: () => null,
  SidepanelSignInCard: () => null,
}));
vi.mock("./NoteEditor", () => ({ NoteEditor: () => null }));

function entry(title: string, category: string, order: number, pinned = true): HandbookEntry {
  return {
    _id: title as HandbookEntry["_id"], kind: "value", title, category, order, pinned,
    comment: undefined, value: "Example", valueFormat: undefined, showInList: undefined,
    fields: undefined, username: undefined, body: undefined, variants: undefined,
    secretPreview: undefined, updatedAt: 0, updatedByName: "Sam",
  };
}

beforeEach(() => { state.entries = []; });

test("pinned arrows skip over entries from other categories", () => {
  state.entries = [entry("Phone", "Store info", 0), entry("Login", "Logins", 1), entry("Address", "Store info", 2)];
  const html = renderToStaticMarkup(<HandbookPage />);
  expect(html).not.toMatch(/aria-label="Move Phone down" disabled=""/);
  expect(html).not.toMatch(/aria-label="Move Address up" disabled=""/);
  expect(html).toMatch(/aria-label="Move Login up" disabled=""/);
  expect(html).toMatch(/aria-label="Move Login down" disabled=""/);
});

test("pinned arrows only allow adjacent entries in the same category", () => {
  state.entries = [entry("Phone", "Store info", 0), entry("Address", "Store info", 1), entry("Login", "Logins", 2)];
  const html = renderToStaticMarkup(<HandbookPage />);
  expect(html).toMatch(/aria-label="Move Phone up" disabled=""/);
  expect(html).not.toMatch(/aria-label="Move Phone down" disabled=""/);
  expect(html).not.toMatch(/aria-label="Move Address up" disabled=""/);
  expect(html).toMatch(/aria-label="Move Address down" disabled=""/);
  expect(html).toMatch(/aria-label="Move Login up" disabled=""/);
  expect(html).toMatch(/aria-label="Move Login down" disabled=""/);
});

test("category groups keep their reorder arrows", () => {
  state.entries = [entry("Phone", "Store info", 0, false), entry("Address", "Store info", 1, false)];
  const html = renderToStaticMarkup(<HandbookPage />);
  expect(html).not.toMatch(/aria-label="Move Phone down" disabled=""/);
  expect(html).not.toMatch(/aria-label="Move Address up" disabled=""/);
});

test("comments keep newlines in a growing textarea and leave Older text alone", () => {
  const existing = { ...entry("Phone", "Store info", 0), comment: "First line\nSecond line", body: "Older text" };
  const html = renderToStaticMarkup(<HandbookEditor entry={existing} initial={draftFor(existing)} categories={["Store info"]} onSaved={vi.fn()} onCancel={vi.fn()} />);
  expect(html).toContain('<textarea class="handbook-comment-input" rows="1">First line\nSecond line</textarea>');
  expect(html).toContain('<textarea rows="3">Older text</textarea>');
  expect(html).toContain("Shown under the title");
});

test("the full list exposes individual copy actions and masks login previews including pinned shortcuts", () => {
  state.entries = [
    { ...entry("Bargain Bin", "General", 0, false), fields: [
      { label: "SKU", value: "bin-front", format: "text" },
      { label: "Barcode", value: "1234567", format: "text" },
    ] },
    { ...entry("Console", "Logins", 1), value: "hidden-example" },
    { ...entry("Store account", "Logins", 2), kind: "secret", username: "example", value: undefined },
  ];
  const html = renderToStaticMarkup(<HandbookPage />);
  expect(html).toContain("SKU");
  expect(html).toContain("Barcode");
  expect(html).toContain("bin-front");
  expect(html).toContain("1234567");
  expect(html).not.toContain("hidden-example");
  expect(html).toContain("••••••••");
  expect(html).toContain("Reveal the Store account password");
});

test("the sidepanel keeps full handbook access above a compact directory and masks legacy logins", () => {
  state.entries = [
    { ...entry("Locations", "General", 0, false), kind: "note", showInList: true,
      body: "A1: Phones\nA2: Tablets\nA3: Accessories\nA4: Cameras" },
    { ...entry("Console Login", "General", 1, false), value: "hidden-example" },
  ];
  const html = renderToStaticMarkup(<HandbookPanel />);
  expect(html).toContain("Open full handbook");
  expect(html).toContain("Cameras");
  expect(html.indexOf("Open full handbook")).toBeLessThan(html.indexOf("Cameras"));
  expect(html).not.toContain("hidden-example");
});

test("inline setup notes retain their visible defaults in both directories", () => {
  state.entries = [{
    ...entry("Computer setup", "General", 0, false), kind: "note", showInList: true,
    body: "**User:** Demo\n**Password:** setup-example",
  }];
  for (const view of [<HandbookPanel />, <HandbookPage />]) {
    const html = renderToStaticMarkup(view);
    expect(html).toContain("handbook-md");
    expect(html).toContain("setup-example");
  }
});

test("login previews show usernames while masking passcodes and plural login titles", () => {
  state.entries = [
    { ...entry("Store Logins", "General", 0), value: "private-example" },
    { ...entry("Console", "Accounts", 1), fields: [
      { label: "Username", value: "example-user", format: "text" },
      { label: "PIN", value: "private-pin", format: "text" },
    ] },
  ];
  for (const view of [<HandbookPanel />, <HandbookPage />]) {
    const html = renderToStaticMarkup(view);
    expect(html).toContain("example-user");
    expect(html).not.toContain("private-");
    expect(html).toContain('role="status"');
  }
});
