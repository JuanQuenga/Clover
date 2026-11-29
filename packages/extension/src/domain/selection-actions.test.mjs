import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTEXT_MENU_ACTION_LIMIT,
  DEFAULT_CONTEXT_ACTIONS,
  fccIdSearchUrl,
  linkToTextHighlight,
  normalizeSelectionActions,
  selectionActionUrl,
} from "./selection-actions.ts";

test("selection actions keep user order, remove duplicates, and cap at three", () => {
  assert.deepEqual(
    normalizeSelectionActions(
      ["google-search", "unknown", "google-search", "look-up", "ask-gemini", "ebay"],
      DEFAULT_CONTEXT_ACTIONS,
    ),
    ["google-search", "look-up", "ask-gemini"],
  );
  assert.deepEqual(normalizeSelectionActions([], DEFAULT_CONTEXT_ACTIONS), []);
  assert.deepEqual(normalizeSelectionActions(null, DEFAULT_CONTEXT_ACTIONS, CONTEXT_MENU_ACTION_LIMIT), DEFAULT_CONTEXT_ACTIONS);
});

test("the right-click menu holds four actions while the popup stays at three", () => {
  const five = ["google-search", "look-up", "ask-gemini", "ebay", "fcc-id"];
  assert.deepEqual(normalizeSelectionActions(five, []), ["google-search", "look-up", "ask-gemini"]);
  assert.deepEqual(
    normalizeSelectionActions(five, [], CONTEXT_MENU_ACTION_LIMIT),
    ["google-search", "look-up", "ask-gemini", "ebay"],
  );
  assert.deepEqual(DEFAULT_CONTEXT_ACTIONS, ["ebay", "google-upc", "pricecharting", "fcc-id"]);
  assert.deepEqual(normalizeSelectionActions(null, DEFAULT_CONTEXT_ACTIONS), ["ebay", "google-upc", "pricecharting"]);
});

test("FCC ID search opens the cleaned ID on fccid.io", () => {
  assert.equal(selectionActionUrl("fcc-id", "BCG-E3091A"), "https://fccid.io/BCG-E3091A");
  assert.equal(fccIdSearchUrl("  FCC ID: bcg-e3091a "), "https://fccid.io/BCG-E3091A");
  assert.equal(fccIdSearchUrl("FCCID 2AB3C XYZ12"), "https://fccid.io/2AB3CXYZ12");
  assert.equal(fccIdSearchUrl("iPhone 15 Pro?"), "https://www.google.com/search?q=FCC%20ID%20for%20iPhone%2015%20Pro%3F");
  assert.equal(fccIdSearchUrl("Apple iPhone 12"), "https://www.google.com/search?q=FCC%20ID%20for%20Apple%20iPhone%2012");
  assert.equal(fccIdSearchUrl("Pixel 8"), "https://www.google.com/search?q=FCC%20ID%20for%20Pixel%208");
  assert.equal(fccIdSearchUrl("Charger"), "https://www.google.com/search?q=FCC%20ID%20for%20Charger");
  assert.equal(fccIdSearchUrl("BCG E3091A"), "https://fccid.io/BCGE3091A");
});

test("search actions encode selected text and non-search actions have no URL", () => {
  assert.equal(
    selectionActionUrl("google-search", "red & blue"),
    "https://www.google.com/search?q=red%20%26%20blue",
  );
  assert.equal(selectionActionUrl("ask-gemini", "red"), null);
});

test("custom actions keep their order and append encoded selected text", () => {
  const custom = { kind: "custom", id: "my-search", label: "My search", iconName: "search-01", iconCodepoint: 0xf14e0, url: "https://example.com/search?q=" };
  assert.deepEqual(normalizeSelectionActions(["ebay", custom, custom, "look-up"], []), ["ebay", custom, "look-up"]);
  assert.equal(selectionActionUrl(custom, "red & blue"), "https://example.com/search?q=red%20%26%20blue");
  assert.equal(selectionActionUrl({ ...custom, url: "https://example.com/search?q=#results" }, "red & blue"), "https://example.com/search?q=red%20%26%20blue#results");
  assert.deepEqual(normalizeSelectionActions([{ ...custom, url: "javascript:alert(1)" }], []), []);
  assert.deepEqual(normalizeSelectionActions([{ ...custom, iconCodepoint: 42 }], []), []);
});

test("highlight links keep the page fragment and add a text directive", () => {
  assert.equal(
    linkToTextHighlight("https://example.com/page#section", "  first\nsecond "),
    "https://example.com/page#section:~:text=first%20second",
  );
  assert.equal(linkToTextHighlight("chrome://settings", "some text"), null);
});
