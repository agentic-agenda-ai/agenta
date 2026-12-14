import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installSyncedAnimations } from "./lib/visibleAnimation";
import "./styles.css";
import "./theme.css";
import "./styles/t3-chat.css";

installSyncedAnimations();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
