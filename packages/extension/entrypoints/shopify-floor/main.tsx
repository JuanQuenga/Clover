import { createRoot } from "react-dom/client";
import { ShopifyFloorPage } from "../../src/components/shopify-floor/ShopifyFloorPage";

const container = document.getElementById("root");
if (container) createRoot(container).render(<ShopifyFloorPage />);
