import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./app/App";
// Bundle the fonts locally (incl. the vietnamese subset) instead of a runtime CDN
// link: this is an OFFLINE Tauri app, so a fonts.googleapis.com request fails with
// no network, falling back to a system font that lacks Vietnamese precomposed glyphs
// (so "Yến Lê" rendered as "Yê´n Lê"). See tools/bundle-fonts.mjs.
import "./fonts.css";
import "./app/styles/index.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
