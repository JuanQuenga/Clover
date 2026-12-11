export const SCANNER_TAB_INSERT_ACTION = "scannerInsertText";

export type NewTabScannerInsertOptions = {
  dictationPhase?: "partial" | "final" | "cancel";
  dictationSessionId?: string;
  format?: string;
  kind?: string;
  dictationSourceLength?: number;
};

export type NewTabScannerInsertResponse = {
  inserted: boolean;
  dictationSessionId?: string;
  final?: boolean;
  sourceLength?: number;
};

export function isNewTabScannerUrl(url: string | undefined): boolean {
  if (typeof url !== "string") return false;
  if (url.startsWith("chrome://newtab")) return true;
  if (!url.startsWith("chrome-extension://")) return false;
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/newtab.html";
  } catch {
    return false;
  }
}

export function isExtensionTabUrl(url: string | undefined): boolean {
  if (typeof url !== "string") return false;
  return url.startsWith("chrome://newtab") || url.startsWith("chrome-extension://");
}

export function applyNewTabScannerText(
  value: string,
  options: NewTabScannerInsertOptions = {},
): { nextValue: string; response: NewTabScannerInsertResponse } {
  const liveSessionId =
    typeof options.dictationSessionId === "string" ? options.dictationSessionId : null;
  const livePhase =
    options.dictationPhase === "partial" ||
    options.dictationPhase === "final" ||
    options.dictationPhase === "cancel"
      ? options.dictationPhase
      : null;
  const isLiveDictation = options.format === "dictation" && liveSessionId !== null;

  if (isLiveDictation) {
    if (livePhase === "cancel") {
      return {
        nextValue: "",
        response: {
          inserted: true,
          dictationSessionId: liveSessionId,
          final: true,
          sourceLength: 0,
        },
      };
    }
    const nextValue = livePhase === "final" ? value.trim() : value.trimStart();
    return {
      nextValue,
      response: {
        inserted: true,
        dictationSessionId: liveSessionId,
        final: livePhase === "final",
        sourceLength: value.length,
      },
    };
  }

  return {
    nextValue: value.trim(),
    response: { inserted: true },
  };
}
