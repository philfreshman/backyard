// The window's entry: Backyard's screens over the preload's API.
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles/base.css";
import { QueryClient } from "@tanstack/react-query";
import { createHashHistory, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createAppRouter } from "./router.tsx";

const router = createAppRouter({
	// The page loads from a file, so the screen's path lives in the hash.
	history: createHashHistory(),
	api: window.backyard,
	queryClient: new QueryClient(),
	commit: __BACKYARD_COMMIT__,
});

const root = document.getElementById("root");
if (!root) throw new Error("The page has no #root element");
createRoot(root).render(
	<StrictMode>
		<RouterProvider router={router} />
	</StrictMode>,
);
