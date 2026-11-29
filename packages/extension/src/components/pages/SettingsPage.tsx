import { useEffect, useState } from "react";
import {
  Barcode,
  Bookmark,
  Calculator,
  ClipboardCheck,
  Check,
  Link2,
  MousePointerClick,
  Images,
  BadgeAlert,
  MapPin,
  Palette,
} from "lucide-react";
import { BookmarkFoldersSettings } from "@/src/components/settings/BookmarkFoldersSettings";
import { BrandingSettings } from "@/src/components/settings/BrandingSettings";
import { CsvCacheSettings } from "@/src/components/settings/CsvCacheSettings";
import { FeatureTogglesSettings } from "@/src/components/settings/FeatureTogglesSettings";
import { FloorLocationsSettings } from "@/src/components/settings/FloorLocationsSettings";
import { SelectionActionsSettings } from "@/src/components/settings/SelectionActionsSettings";
import { ShopifyAuditSettings } from "@/src/components/settings/ShopifyAuditSettings";
import { TopOffersSettings } from "@/src/components/settings/TopOffersSettings";
import { applyDocumentBrand } from "@/src/domain/extension-brand";
import { useExtensionBrand } from "@/src/hooks/useExtensionBrand";
import { useExtensionSettings } from "@/src/hooks/useExtensionSettings";

const NAV_ITEMS = [
  { href: "#branding", icon: Palette, label: "Icon & Name" },
  { href: "#bookmarks", icon: Bookmark, label: "Bookmarks" },
  { href: "#ebay", icon: BadgeAlert, label: "Sold Listing Warning" },
  { href: "#upc", icon: Barcode, label: "UPC Highlighter" },
  { href: "#contextmenu", icon: MousePointerClick, label: "Context Menu" },
  { href: "#selection-actions", icon: MousePointerClick, label: "Selected text actions" },
  { href: "#shopify-audit", icon: ClipboardCheck, label: "Shopify product audit" },
  { href: "#front-of-house", icon: MapPin, label: "Retail locations" },
  { href: "#mobilephotos", icon: Images, label: "Mobile Photos" },
  { href: "#csvlinks", icon: Link2, label: "Quick Links" },
  { href: "#topoffers", icon: Calculator, label: "Offer Calculator" },
];

export default function SettingsPage() {
  const { settings, isSaved, saveSettings, resetSettings } =
    useExtensionSettings();
  const {
    brand,
    settings: brandSettings,
    isSaved: isBrandSaved,
    saveBrand,
    resetBrand,
  } = useExtensionBrand();
  const [version, setVersion] = useState<string>("");

  useEffect(() => {
    applyDocumentBrand(brand, `${brand.name} Settings`);
  }, [brand]);

  useEffect(() => {
    setVersion(chrome.runtime.getManifest().version);

    const handleHashChange = () => {
      const hash = window.location.hash.substring(1);
      if (hash) {
        setTimeout(() => {
          const element = document.getElementById(hash);
          if (element) {
            element.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }, 100);
      }
    };

    handleHashChange();
    window.addEventListener("hashchange", handleHashChange);

    return () => {
      window.removeEventListener("hashchange", handleHashChange);
    };
  }, []);

  return (
    <div className="min-h-screen bg-gradient-to-br from-background via-background to-muted/20 text-foreground">
      <div className="sticky top-0 z-50 w-full border-b border-border/40 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="flex h-16 items-center px-6">
          <div className="flex items-center gap-3">
            <img
              src={brand.iconUrl}
              alt={brand.name}
              className="w-10 h-10 object-contain"
            />
            <div>
              <h1 className="text-lg font-bold">{brand.name} Settings</h1>
              {version && (
                <p className="text-xs text-muted-foreground">
                  Version {version}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                Sign in from the {brand.name} side panel to sync settings across computers.
              </p>
            </div>
          </div>
          <div className="ml-auto flex items-center gap-3">
            {(isSaved || isBrandSaved) && (
              <div className="flex items-center gap-2 px-3 py-1.5 text-green-700 bg-green-50 rounded-lg">
                <Check className="w-4 h-4" />
                <span className="text-sm font-medium">Saved on this device</span>
              </div>
            )}
            <button
              onClick={() => void Promise.all([resetSettings(), resetBrand()])}
              className="px-4 py-2 bg-muted text-foreground rounded-lg hover:bg-muted/80 transition-colors text-sm font-medium"
            >
              Reset to Defaults
            </button>
          </div>
        </div>
      </div>

      <div className="flex max-w-[1800px] mx-auto">
        <aside className="sticky top-16 h-[calc(100vh-4rem)] w-64 border-r border-border/40 bg-background/50 backdrop-blur p-6">
          <nav className="space-y-1">
            {NAV_ITEMS.map(({ href, icon: Icon, label }) => (
              <a
                key={href}
                href={href}
                className="flex items-center gap-3 px-3 py-2 text-sm font-medium rounded-lg hover:bg-muted/50 transition-colors text-foreground"
              >
                <Icon className="w-4 h-4" />
                {label}
              </a>
            ))}
          </nav>
        </aside>

        <main className="flex-1 p-8 space-y-12 max-w-5xl">
          <BrandingSettings
            brand={brand}
            settings={brandSettings}
            saveBrand={saveBrand}
            resetBrand={resetBrand}
          />
          <FeatureTogglesSettings
            settings={settings}
            saveSettings={saveSettings}
          />
          <SelectionActionsSettings settings={settings} saveSettings={saveSettings} />
          <ShopifyAuditSettings />
          <FloorLocationsSettings />
          <BookmarkFoldersSettings
            settings={settings}
            saveSettings={saveSettings}
          />
          <CsvCacheSettings settings={settings} saveSettings={saveSettings} />
          <TopOffersSettings settings={settings} saveSettings={saveSettings} />
        </main>
      </div>
    </div>
  );
}
