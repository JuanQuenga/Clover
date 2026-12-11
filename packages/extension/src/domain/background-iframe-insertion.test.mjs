import assert from "node:assert/strict";
import test from "node:test";

import {
  createScannerTextInserter,
  insertTextAtTrackedEditableFromBackground,
} from "../background/scanner-text-insertion.ts";
import { createMobileCaptureTargetController } from "../background/mobile-capture-targets.ts";
import {
  SCANNER_TAB_INSERT_ACTION,
  applyNewTabScannerText,
  isNewTabScannerUrl,
} from "./newtab-scanner-insert.ts";

test("scanner text insertion targets the tracked iframe when the cursor is inside one", async () => {
  const executeCalls = [];
  const inserter = createScannerTextInserter({
    chromeApi: {
      tabs: { query: async () => [{ id: 42 }] },
      scripting: {
        executeScript: async (call) => {
          executeCalls.push(call);
          return [{ result: { inserted: true } }];
        },
      },
    },
    log: () => {},
    getTrackedTarget: () => ({ frameId: 7, cursor: "Description" }),
    copyWithOffscreen: async () => {
      throw new Error("clipboard fallback should not run");
    },
  });

  const inserted = await inserter.insertScannerText("hello");

  assert.equal(inserted, true);
  assert.equal(executeCalls.length, 1);
  assert.deepEqual(executeCalls[0].target, { tabId: 42, frameIds: [7] });
});

test("scanner text insertion prefers the stored cursor tab when the active tab changed", async () => {
  const executeCalls = [];
  const inserter = createScannerTextInserter({
    chromeApi: {
      tabs: { query: async () => [{ id: 99 }] },
      scripting: {
        executeScript: async (call) => {
          executeCalls.push(call);
          return [{ result: { inserted: true } }];
        },
      },
    },
    log: () => {},
    getTrackedTarget: () => ({ tabId: 42, frameId: 7, cursor: "Description" }),
    copyWithOffscreen: async () => {
      throw new Error("clipboard fallback should not run");
    },
  });

  const inserted = await inserter.insertScannerText("hello");

  assert.equal(inserted, true);
  assert.deepEqual(executeCalls[0].target, { tabId: 42, frameIds: [7] });
});

test("scanner text insertion can use a stored cursor target when no active tab is available", async () => {
  const executeCalls = [];
  const inserter = createScannerTextInserter({
    chromeApi: {
      tabs: { query: async () => [] },
      scripting: {
        executeScript: async (call) => {
          executeCalls.push(call);
          return [{ result: { inserted: true } }];
        },
      },
    },
    log: () => {},
    getTrackedTarget: () => ({ tabId: 42, frameId: 7, cursor: "Description" }),
    copyWithOffscreen: async () => {
      throw new Error("clipboard fallback should not run");
    },
  });

  const inserted = await inserter.insertScannerText("hello");

  assert.equal(inserted, true);
  assert.deepEqual(executeCalls[0].target, { tabId: 42, frameIds: [7] });
});

test("scanner text insertion falls back to the main frame if tracked iframe injection fails", async () => {
  const executeCalls = [];
  const logs = [];
  const inserter = createScannerTextInserter({
    chromeApi: {
      tabs: { query: async () => [{ id: 42 }] },
      scripting: {
        executeScript: async (call) => {
          executeCalls.push(call);
          if (executeCalls.length === 1) throw new Error("frame gone");
          return [{ result: { inserted: true } }];
        },
      },
    },
    log: (...args) => logs.push(args),
    getTrackedTarget: () => ({ frameId: 7, cursor: "Description" }),
    copyWithOffscreen: async () => {
      throw new Error("clipboard fallback should not run");
    },
  });

  const inserted = await inserter.insertScannerText("hello");

  assert.equal(inserted, true);
  assert.deepEqual(executeCalls.map((call) => call.target), [
    { tabId: 42, frameIds: [7] },
    { tabId: 42 },
  ]);
  assert.equal(logs[0][0], "scanner frame insert fallback");
});

test("mobile capture target tracking preserves sender frame id for later insertion", async () => {
  const offscreenMessages = [];
  const controller = createMobileCaptureTargetController({
    chromeApi: {
      tabs: {
        query: async () => [
          { id: 42, title: "Product page", url: "https://example.test/product" },
        ],
      },
    },
    log: () => {},
    sendScannerOffscreenMessage: async (message) => {
      offscreenMessages.push(message);
    },
  });

  await controller.updateMobileCaptureTarget(
    { cursor: "Description", tabTitle: "Old title", url: "https://old.test" },
    { tab: { id: 42, windowId: 9 }, frameId: 5 }
  );

  assert.deepEqual(controller.getTrackedTarget(42), {
    browser: "Chrome",
    tabId: 42,
    windowId: 9,
    tabTitle: "Old title",
    url: "https://old.test",
    cursor: "Description",
    frameId: 5,
    updatedAt: controller.getTrackedTarget(42).updatedAt,
  });
  assert.equal(offscreenMessages[0].action, "scannerOffscreenUpdateTarget");

  const activeTarget = await controller.getMobileCaptureTarget();
  assert.equal(activeTarget.frameId, 5);
  assert.equal(activeTarget.tabTitle, "Product page");
  assert.equal(activeTarget.url, "https://example.test/product");
});

test("scanner text insertion supports rich editable documents", () => {
  const events = [];
  const body = installFakeDom({ tagName: "BODY", isContentEditable: false, events });
  globalThis.document.designMode = "on";
  globalThis.document.body = body;

  const result = insertTextAtTrackedEditableFromBackground("rich text");

  assert.deepEqual(result, { inserted: true });
  assert.deepEqual(globalThis.document.execCommands, [["insertText", false, "rich text"]]);
  assert.deepEqual(events.map((event) => [event.type, event.inputType, event.composed]), [
    ["beforeinput", "insertText", true],
    ["input", "insertText", true],
    ["change", undefined, true],
  ]);
});

test("scanner text insertion uses native setters and composed input events", () => {
  const events = [];
  const input = installFakeDom({ tagName: "INPUT", value: "abc", events });
  input.selectionStart = 1;
  input.selectionEnd = 2;

  const result = insertTextAtTrackedEditableFromBackground("Z");

  assert.deepEqual(result, { inserted: true });
  assert.equal(input.value, "aZc");
  assert.equal(input.nativeSetterUsed, true);
  assert.deepEqual(events.map((event) => [event.type, event.inputType, event.data, event.composed]), [
    ["beforeinput", "insertText", "Z", true],
    ["input", "insertText", "Z", true],
    ["change", undefined, undefined, true],
  ]);
});

test("live dictation replaces the provisional text at the tracked input cursor", () => {
  const events = [];
  const input = installFakeDom({ tagName: "INPUT", value: "Before: ", events });

  const partial = insertTextAtTrackedEditableFromBackground("hello", {
    dictationPhase: "partial",
    dictationSessionId: "draft-1",
    format: "dictation",
  });
  const updated = insertTextAtTrackedEditableFromBackground("hello world", {
    dictationPhase: "partial",
    dictationSessionId: "draft-1",
    format: "dictation",
  });
  const final = insertTextAtTrackedEditableFromBackground("hello world", {
    dictationPhase: "final",
    dictationSessionId: "draft-1",
    format: "dictation",
  });

  assert.equal(input.value, "Before: hello world");
  assert.deepEqual(partial, {
    inserted: true,
    dictationSessionId: "draft-1",
    final: false,
    sourceLength: 5,
  });
  assert.equal(updated.inserted, true);
  assert.equal(final.final, true);
  assert.equal(globalThis.window.__voltLiveDictation, null);
});

test("canceling live dictation removes provisional text at the tracked input cursor", () => {
  const events = [];
  const input = installFakeDom({ tagName: "INPUT", value: "Before: ", events });

  insertTextAtTrackedEditableFromBackground("temporary", {
    dictationPhase: "partial",
    dictationSessionId: "draft-cancel",
    format: "dictation",
  });
  const canceled = insertTextAtTrackedEditableFromBackground("", {
    dictationPhase: "cancel",
    dictationSessionId: "draft-cancel",
    format: "dictation",
  });

  assert.equal(input.value, "Before: ");
  assert.equal(canceled.inserted, true);
  assert.equal(globalThis.window.__voltLiveDictation, null);
});

test("scanner text insertion messages the active New Tab directly instead of using executeScript", async () => {
  const tabMessages = [];
  let executeCalled = false;
  const inserter = createScannerTextInserter({
    chromeApi: {
      tabs: {
        query: async () => [{ id: 99, url: "chrome://newtab/" }],
        sendMessage: async (tabId, message) => {
          tabMessages.push({ tabId, message });
          return { inserted: true };
        },
      },
      scripting: {
        executeScript: async () => {
          executeCalled = true;
          throw new Error("Cannot access a chrome:// URL");
        },
      },
    },
    log: () => {},
    getTrackedTarget: () => ({ tabId: 42, frameId: 7, url: "https://admin.shopify.com", cursor: "Title" }),
    copyWithOffscreen: async () => {
      throw new Error("clipboard fallback should not run");
    },
  });

  const inserted = await inserter.insertScannerText("012345678905", { kind: "barcode" });

  assert.equal(inserted, true);
  assert.equal(executeCalled, false);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].tabId, 99);
  assert.equal(tabMessages[0].message.action, SCANNER_TAB_INSERT_ACTION);
  assert.equal(tabMessages[0].message.text, "012345678905");
});

test("isNewTabScannerUrl matches chrome://newtab and extension newtab.html only", () => {
  assert.equal(isNewTabScannerUrl("chrome://newtab/"), true);
  assert.equal(isNewTabScannerUrl("chrome-extension://abcdefghijklmnopabcdefghijklmnop/newtab.html"), true);
  assert.equal(isNewTabScannerUrl("chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html"), false);
  assert.equal(isNewTabScannerUrl("https://admin.shopify.com/"), false);
});

test("applyNewTabScannerText replaces input text for scans and supports live dictation phases", () => {
  assert.deepEqual(applyNewTabScannerText("  TUF-RTX4090-024G-GAMING\n"), {
    nextValue: "TUF-RTX4090-024G-GAMING",
    response: { inserted: true },
  });
  assert.deepEqual(
    applyNewTabScannerText(" rtx 4090", {
      format: "dictation",
      dictationSessionId: "d1",
      dictationPhase: "partial",
    }),
    {
      nextValue: "rtx 4090",
      response: { inserted: true, dictationSessionId: "d1", final: false, sourceLength: 9 },
    },
  );
  assert.deepEqual(
    applyNewTabScannerText("rtx 4090 ", {
      format: "dictation",
      dictationSessionId: "d1",
      dictationPhase: "final",
    }),
    {
      nextValue: "rtx 4090",
      response: { inserted: true, dictationSessionId: "d1", final: true, sourceLength: 9 },
    },
  );
  assert.deepEqual(
    applyNewTabScannerText("", {
      format: "dictation",
      dictationSessionId: "d1",
      dictationPhase: "cancel",
    }),
    {
      nextValue: "",
      response: { inserted: true, dictationSessionId: "d1", final: true, sourceLength: 0 },
    },
  );
});

function installFakeDom({ tagName, value = "", isContentEditable = false, events }) {
  class FakeHTMLElement {
    constructor() {
      this.tagName = tagName;
      this.isContentEditable = isContentEditable;
    }

    getAttribute() {
      return null;
    }

    focus() {
      globalThis.document.activeElement = this;
    }

    dispatchEvent(event) {
      events.push(event);
      return true;
    }
  }

  class FakeInputElement extends FakeHTMLElement {
    constructor() {
      super();
      this.selectionStart = value.length;
      this.selectionEnd = value.length;
      this.nativeSetterUsed = false;
      this._value = value;
    }

    get value() {
      return this._value;
    }

    set value(nextValue) {
      this.nativeSetterUsed = true;
      this._value = nextValue;
    }
  }

  class FakeTextAreaElement extends FakeInputElement {}
  class FakeInputEvent {
    constructor(type, init = {}) {
      Object.assign(this, init, { type });
    }
  }
  class FakeEvent {
    constructor(type, init = {}) {
      Object.assign(this, init, { type });
    }
  }

  const element = tagName === "INPUT" ? new FakeInputElement() : new FakeHTMLElement();
  globalThis.HTMLElement = FakeHTMLElement;
  globalThis.HTMLInputElement = FakeInputElement;
  globalThis.HTMLTextAreaElement = FakeTextAreaElement;
  globalThis.InputEvent = FakeInputEvent;
  globalThis.Event = FakeEvent;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: { writeText: async () => {} },
    },
  });
  globalThis.window = {
    getSelection: () => null,
  };
  globalThis.document = {
    activeElement: element,
    body: {},
    designMode: "off",
    documentElement: {},
    execCommands: [],
    addEventListener: () => {},
    createRange: () => {
      throw new Error("range should not be needed in this test");
    },
    execCommand: (...args) => {
      globalThis.document.execCommands.push(args);
      return true;
    },
  };

  return element;
}
