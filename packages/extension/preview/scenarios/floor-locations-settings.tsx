import "@/entrypoints/options/options.css";
import { FloorLocationsSettings } from "@/src/components/settings/FloorLocationsSettings";
import { shopifyStatus } from "../fixtures/shopify";
import { defineScenario } from "../scenario";

// ?saved=1 starts from a saved, labelled list instead of the defaults.
const saved = new URLSearchParams(location.search).get("saved") === "1";
export default defineScenario({
  description: "Settings: Front of House locations (codes, labels, shelf counts) for the connected store (?saved=1 for a labelled list)",
  viewport: { width: 1000, height: 820 },
  chrome: {
    messages: { shopifyAuditStatus: shopifyStatus },
    storage: saved
      ? {
        local: {
          shopifyFloorLocations: {
            "volt-demo.myshopify.com": [
              { id: "S1", name: "Front wall", shelves: 3 },
              { id: "F1", name: "Games tower", shelves: 4 },
              { id: "D1", name: "Laptops", shelves: 4 },
              { id: "C1", name: "Phones by register", shelves: 2 },
              { id: "C2", name: "Cameras", shelves: 2 },
            ],
          },
        },
      }
      : undefined,
  },
  render: () => <div className="mx-auto max-w-4xl p-8"><FloorLocationsSettings /></div>,
});
