import { useCallback, useEffect, useState } from "react";
import {
  parseFloorCheckState,
  SHOPIFY_FLOOR_CHECK_KEY,
  withFloorCheckMark,
  type FloorCheckMark,
  type FloorCheckMarks,
} from "../domain/front-of-store";

async function readState() {
  return parseFloorCheckState((await chrome.storage.local.get(SHOPIFY_FLOOR_CHECK_KEY))[SHOPIFY_FLOOR_CHECK_KEY]);
}

/**
 * The store's in-progress floor check. Saved in chrome.storage.local per store,
 * so a refresh, a closed tab, or another open floor page keeps the same marks.
 */
export function useFloorCheck(shop: string | null) {
  const [marks, setMarks] = useState<FloorCheckMarks>({});

  useEffect(() => {
    setMarks({});
    if (!shop) return;
    let canceled = false;
    void readState().then((state) => { if (!canceled) setMarks(state[shop]?.marks ?? {}); }).catch(() => undefined);
    const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area !== "local" || !(SHOPIFY_FLOOR_CHECK_KEY in changes)) return;
      setMarks(parseFloorCheckState(changes[SHOPIFY_FLOOR_CHECK_KEY].newValue)[shop]?.marks ?? {});
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      canceled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [shop]);

  const save = useCallback(async (update: (marks: FloorCheckMarks) => FloorCheckMarks) => {
    if (!shop) return;
    const state = await readState();
    const next = update(state[shop]?.marks ?? {});
    setMarks(next);
    const rest = Object.fromEntries(Object.entries(state).filter(([key]) => key !== shop));
    await chrome.storage.local.set({
      [SHOPIFY_FLOOR_CHECK_KEY]: Object.keys(next).length ? { ...rest, [shop]: { marks: next, updatedAt: Date.now() } } : rest,
    });
  }, [shop]);

  /** Setting the mark an item already has clears it. */
  const toggleMark = useCallback((key: string, mark: FloorCheckMark) => (
    save((current) => withFloorCheckMark(current, key, current[key] === mark ? null : mark))
  ), [save]);
  const reset = useCallback(() => save(() => ({})), [save]);

  return { marks, toggleMark, reset };
}
