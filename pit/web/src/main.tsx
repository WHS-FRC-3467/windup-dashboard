import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../../../dashboard/src/styles.css";
import "./pit.css";
import { App } from "./App.tsx";

/** If a screen breaks, say so and reload, so the TV never stays blank with nobody at the keyboard. */
class Recover extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    window.setTimeout(() => window.location.reload(), 5000);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="pit-message" role="alert" style={{ height: "100vh" }}>
        <h2>This screen had a problem</h2>
        <p>Reloading in a few seconds</p>
      </div>
    );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Recover>
      <App />
    </Recover>
  </StrictMode>,
);
