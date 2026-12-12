import { createRoot } from "react-dom/client";
import App from "./app";
import GalaGame from "./learn/GalaGame";
import MemoryPage from "./memory/MemoryPage";
import "./style.css";
import "./learn/learn.css";

// One URL-driven switch: the workbench stays the default, /?view=learn opens the
// learning module and /?view=memory the unified memory page, without touching the
// existing workbench behaviour.
const view = new URLSearchParams(location.search).get("view");
createRoot(document.getElementById("root")!).render(
  view === "learn" ? <GalaGame /> : view === "memory" ? <MemoryPage /> : <App />,
);
