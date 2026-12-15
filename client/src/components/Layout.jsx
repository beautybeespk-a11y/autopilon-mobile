import { useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import Sidebar from "./Sidebar.jsx";
import MobileNav from "./MobileNav.jsx";
import Topbar from "./Topbar.jsx";
import OnboardingFlow from "./OnboardingFlow.jsx";
import { useAuth } from "../lib/auth.jsx";

export default function Layout() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  // Chat is a full-bleed workspace (history flush to the app menu, thread
  // filling the rest, like Muse/ChatGPT); every other page keeps the
  // centred max-width column.
  const isChat = pathname === "/app/chat";
  // Dismissed locally the instant the user finishes/skips, without waiting
  // on a refetch of `user` — the backend call still happens (see
  // OnboardingFlow's finish()), this just keeps the UI responsive.
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const showOnboarding = user && !user.onboardingCompleted && !onboardingDismissed;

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
      {showOnboarding && <OnboardingFlow onDone={() => setOnboardingDismissed(true)} />}
    </div>
  );
}
