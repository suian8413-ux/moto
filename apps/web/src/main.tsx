import { createRoot } from "react-dom/client";
import App from "./app";
import GalaGame from "./learn/GalaGame";
import "./style.css";
import "./learn/learn.css";

// One URL-driven switch: the workbench stays the default, /?view=learn opens the
// learning module without touching the existing workbench behaviour.
const view = new URLSearchParams(location.search).get("view");
createRoot(document.getElementById("root")!).render(view === "learn" ? <GalaGame /> : <App />);
