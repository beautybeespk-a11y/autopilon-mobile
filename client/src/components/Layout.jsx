import { Outlet, useLocation } from "react-router-dom";
import Sidebar from "./Sidebar.jsx";
import MobileNav from "./MobileNav.jsx";
import Topbar from "./Topbar.jsx";

export default function Layout() {
  const { pathname } = useLocation();
  // Chat is a full-bleed workspace (history flush to the app menu, thread
  // filling the rest, like Muse/ChatGPT); every other page keeps the
  // centred max-width column.
  const isChat = pathname === "/app/chat";
  // Onboarding is the dashboard setup checklist (real-state, resumable),
  // not a blocking modal — see components/OnboardingChecklist.jsx.

  return (
    <div className="flex h-full">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <MobileNav />
        <Topbar />
        {isChat ? (
          <main className="flex min-h-0 flex-1 flex-col overflow-hidden pb-20 md:pb-0">
            <div className="min-h-0 w-full flex-1">
              <Outlet />
            </div>
          </main>
        ) : (
          <main className="flex-1 overflow-y-auto pb-20 md:pb-0">
            <div className="mx-auto w-full max-w-6xl px-4 py-6 md:px-8 md:py-8">
              <Outlet />
            </div>
          </main>
        )}
      </div>
    </div>
  );
}
