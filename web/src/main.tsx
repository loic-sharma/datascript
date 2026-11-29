import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { TooltipProvider } from "./components/ui/index.ts";
import "./index.css";
import { ThemeProvider } from "./theme/index.ts";

async function mount(): Promise<void> {
  const rootEl = document.getElementById("root");
  if (!rootEl) {
    throw new Error("Missing #root mount element");
  }

  let RootComponent: ComponentType = App;
  let persistLocal = true;

  // Dev-only design-system gallery (`/__gallery`). Static `import.meta.env.DEV` gating ensures
  // Vite excludes `GalleryPage.tsx` and its dependencies from production `web/dist/` bundles.
  if (import.meta.env.DEV && window.location.pathname === "/__gallery") {
    const mod = await import("./gallery/GalleryPage.tsx");
    RootComponent = mod.GalleryPage;
    persistLocal = false;
  }

  createRoot(rootEl).render(
    <StrictMode>
      <ThemeProvider persistLocal={persistLocal}>
        <TooltipProvider>
          <RootComponent />
        </TooltipProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}

void mount();
