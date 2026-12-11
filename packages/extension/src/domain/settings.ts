import type { CmdkSettings } from "../types/settings";
import {
  CONTEXT_MENU_ACTION_LIMIT,
  DEFAULT_CONTEXT_ACTIONS,
  DEFAULT_POPUP_ACTIONS,
  normalizeSelectionActions,
} from "./selection-actions";
import {
  DEFAULT_ENABLED_OFFER_TYPES,
  DEFAULT_TOP_OFFERS_SETTINGS,
  migrateDefaultTopOfferRates,
} from "./top-offers";

function cloneRateTable<T extends { rules: Array<unknown> }>(table: T): T {
  return {
    ...table,
    rules: [...table.rules],
  };
}

export const DEFAULT_SETTINGS: CmdkSettings = {
  enabledSources: {
    tabs: true,
    bookmarks: true,
    history: true,
    quickLinks: true,
    tools: true,
    searchProviders: true,
  },
  sourceOrder: [
    "tabs",
    "quickLinks",
    "bookmarks",
    "tools",
    "searchProviders",
    "history",
  ],
  enabledSearchProviders: {
    google: true,
    amazon: true,
    bestbuy: true,
    ebay: true,
    pricecharting: true,
    barcodelookup: true,
    upcitemdb: true,
    youtube: true,
    github: true,
    twitter: true,
    homedepot: true,
    lowes: true,
    menards: true,
    microcenter: true,
  },
  customSearchProviders: [],
  shopifyButtons: {
    enabled: true,
  },
  newTabOverride: {
    enabled: true,
  },
  bookmarkFolderIds: [],
  soldListingWarning: {
    enabled: true,
  },
  upcHighlighter: {
    enabled: true,
  },
  csvLinks: {
    customUrl: "",
  },
  contextMenu: {
    enabled: true,
    selectionSuggestionsEnabled: true,
    selectionPopupActions: [...DEFAULT_POPUP_ACTIONS],
    contextMenuSelectionActions: [...DEFAULT_CONTEXT_ACTIONS],
  },
  mobilePhotoDownloads: {
    autoDeleteEnabled: true,
    retentionHours: 24,
  },
  topOffers: DEFAULT_TOP_OFFERS_SETTINGS,
};

export const ALL_SOURCE_KEYS = [...DEFAULT_SETTINGS.sourceOrder];

export function mergeSettings(stored?: Partial<CmdkSettings>): CmdkSettings {
  if (!stored) {
    return structuredCloneSettings(DEFAULT_SETTINGS);
  }

  const sanitizedOrder = Array.isArray(stored.sourceOrder)
    ? stored.sourceOrder.filter((key) => ALL_SOURCE_KEYS.includes(key))
    : [];
  const mergedSourceOrder = [...sanitizedOrder];
  for (const key of ALL_SOURCE_KEYS) {
    if (!mergedSourceOrder.includes(key)) {
      mergedSourceOrder.push(key);
    }
  }

  const customRates = migrateDefaultTopOfferRates(stored.topOffers?.customRates);

  const enabledSearchProviders = {
    ...DEFAULT_SETTINGS.enabledSearchProviders,
    ...(stored.enabledSearchProviders || {}),
  };

  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    enabledSources: {
      ...DEFAULT_SETTINGS.enabledSources,
      ...(stored.enabledSources || {}),
    },
    sourceOrder: mergedSourceOrder,
    enabledSearchProviders,
    customSearchProviders: stored.customSearchProviders
      ? [...stored.customSearchProviders]
      : [...DEFAULT_SETTINGS.customSearchProviders],
    shopifyButtons: {
      ...(DEFAULT_SETTINGS.shopifyButtons || {}),
      ...(stored.shopifyButtons || {}),
    },
    newTabOverride: {
      ...(DEFAULT_SETTINGS.newTabOverride || {}),
      ...(stored.newTabOverride || {}),
    },
    bookmarkFolderIds: stored.bookmarkFolderIds
      ? [...stored.bookmarkFolderIds]
      : [...(DEFAULT_SETTINGS.bookmarkFolderIds || [])],
    soldListingWarning: {
      ...(DEFAULT_SETTINGS.soldListingWarning || {}),
      ...(stored.soldListingWarning || {}),
    },
    upcHighlighter: {
      ...(DEFAULT_SETTINGS.upcHighlighter || {}),
      ...(stored.upcHighlighter || {}),
    },
    csvLinks: {
      ...(DEFAULT_SETTINGS.csvLinks || {}),
      ...(stored.csvLinks || {}),
    },
    contextMenu: {
      ...(DEFAULT_SETTINGS.contextMenu || {}),
      ...(stored.contextMenu || {}),
      selectionPopupActions: normalizeSelectionActions(
        stored.contextMenu?.selectionPopupActions,
        DEFAULT_POPUP_ACTIONS,
      ),
      contextMenuSelectionActions: normalizeSelectionActions(
        stored.contextMenu?.contextMenuSelectionActions,
        DEFAULT_CONTEXT_ACTIONS,
        CONTEXT_MENU_ACTION_LIMIT,
      ),
    },
    mobilePhotoDownloads: {
      ...(DEFAULT_SETTINGS.mobilePhotoDownloads || {}),
      ...(stored.mobilePhotoDownloads || {}),
      retentionHours:
        typeof stored.mobilePhotoDownloads?.retentionHours === "number" &&
        Number.isFinite(stored.mobilePhotoDownloads.retentionHours) &&
        stored.mobilePhotoDownloads.retentionHours > 0
          ? stored.mobilePhotoDownloads.retentionHours
          : DEFAULT_SETTINGS.mobilePhotoDownloads!.retentionHours,
    },
    topOffers: {
      ...(DEFAULT_SETTINGS.topOffers || {}),
      ...(stored.topOffers || {}),
      customRates: {
        standard: {
          ...DEFAULT_SETTINGS.topOffers!.customRates!.standard,
          ...customRates.standard,
          rules:
            customRates.standard.rules ||
            DEFAULT_SETTINGS.topOffers!.customRates!.standard.rules,
        },
        premium: {
          ...DEFAULT_SETTINGS.topOffers!.customRates!.premium,
          ...customRates.premium,
          rules:
            customRates.premium.rules ||
            DEFAULT_SETTINGS.topOffers!.customRates!.premium.rules,
        },
        checkout: {
          ...(DEFAULT_SETTINGS.topOffers!.customRates!.checkout || {}),
          ...(customRates.checkout || {}),
          percentage:
            customRates.checkout?.percentage ??
            DEFAULT_SETTINGS.topOffers!.customRates!.checkout!.percentage,
        },
        newCustomer: {
          ...DEFAULT_SETTINGS.topOffers!.customRates!.newCustomer!,
          ...(customRates.newCustomer || {}),
          rules:
            customRates.newCustomer?.rules ||
            DEFAULT_SETTINGS.topOffers!.customRates!.newCustomer!.rules,
        },
      },
      startingRates: {
        ...(stored.topOffers?.startingRates || {}),
        standard: stored.topOffers?.startingRates?.standard
          ? cloneRateTable(stored.topOffers.startingRates.standard)
          : undefined,
        premium: stored.topOffers?.startingRates?.premium
          ? cloneRateTable(stored.topOffers.startingRates.premium)
          : undefined,
        checkout: stored.topOffers?.startingRates?.checkout
          ? cloneRateTable(stored.topOffers.startingRates.checkout)
          : undefined,
        newCustomer: stored.topOffers?.startingRates?.newCustomer
          ? cloneRateTable(stored.topOffers.startingRates.newCustomer)
          : undefined,
      },
      customOffers: stored.topOffers?.customOffers
        ? stored.topOffers.customOffers.map((offer) => ({
            ...offer,
            enabled: offer.enabled ?? true,
            rules: [...offer.rules],
            startingRules: offer.startingRules
              ? [...offer.startingRules]
              : undefined,
          }))
        : [...(DEFAULT_SETTINGS.topOffers?.customOffers || [])],
      enabledOfferTypes: {
        ...DEFAULT_ENABLED_OFFER_TYPES,
        ...(stored.topOffers?.enabledOfferTypes || {}),
      },
    },
  };
}

export function structuredCloneSettings(settings: CmdkSettings): CmdkSettings {
  const cloned = structuredClone(settings);
  cloned.bookmarkFolderIds = cloned.bookmarkFolderIds ?? [];
  cloned.shopifyButtons = cloned.shopifyButtons ?? {};
  cloned.newTabOverride = cloned.newTabOverride ?? {};
  cloned.soldListingWarning = cloned.soldListingWarning ?? {};
  cloned.upcHighlighter = cloned.upcHighlighter ?? {};
  cloned.csvLinks = cloned.csvLinks ?? {};
  cloned.contextMenu = {
    ...(cloned.contextMenu ?? {}),
    selectionPopupActions: normalizeSelectionActions(cloned.contextMenu?.selectionPopupActions, DEFAULT_POPUP_ACTIONS),
    contextMenuSelectionActions: normalizeSelectionActions(cloned.contextMenu?.contextMenuSelectionActions, DEFAULT_CONTEXT_ACTIONS, CONTEXT_MENU_ACTION_LIMIT),
  };
  cloned.mobilePhotoDownloads = cloned.mobilePhotoDownloads ?? {};
  cloned.topOffers = {
    ...(cloned.topOffers ?? {}),
    customOffers: (cloned.topOffers?.customOffers ?? []).map((offer) => ({
      ...offer,
      enabled: offer.enabled ?? true,
    })),
    enabledOfferTypes: {
      ...DEFAULT_ENABLED_OFFER_TYPES,
      ...(cloned.topOffers?.enabledOfferTypes ?? {}),
    },
  };
  return cloned;
}
