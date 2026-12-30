import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../dashboard/src/styles.css";
import "./pit.css";
import { App } from "./App.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
