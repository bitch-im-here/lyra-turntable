// P8.3b e2e entry: install the mocked IPC first, then mount the real <App/>.
// Not StrictMode — we want clean, single IPC call counts for assertions.
import "./install-mocks";
import { createRoot } from "react-dom/client";
import App from "../../../src/app/App";
import "../../../src/fonts.css"; // bundled Vietnamese fonts, like the real app (main.tsx)
import "../../../src/app/styles/index.css";

createRoot(document.getElementById("root")!).render(<App />);
