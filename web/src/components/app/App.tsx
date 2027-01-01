import { useState } from "react";
import { Toaster } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { StoreProvider, useStore } from "@/lib/store";
import { BOOTSTRAP_ERROR_TITLE } from "@/lib/strings";
import { AppShell } from "./AppShell";
import { LoadErrorState } from "./common";
import { TaskDialogProvider } from "./TaskDialog";
import BoardPage from "./board/BoardPage";
import BacklogPage from "./backlog/BacklogPage";
import CalendarPage from "./calendar/CalendarPage";
import DashboardPage from "./dashboard/DashboardPage";
import EpicsPage from "./epics/EpicsPage";
import TimePage from "./focus/TimePage";
import TodayPage from "./today/TodayPage";
import PlanningPage from "./planning/PlanningPage";
import RecurringPage from "./recurring/RecurringPage";
import SettingsPage from "./settings/SettingsPage";
import VisionPage from "./vision/VisionPage";
import { ConfirmProvider } from "./ConfirmDialog";

const PAGES: Record<string, () => React.ReactElement> = {
  board: BoardPage,
  calendar: CalendarPage,
  today: TodayPage,
  backlog: BacklogPage,
  epics: EpicsPage,
  vision: VisionPage,
  recurring: RecurringPage,
  planning: PlanningPage,
  dashboard: DashboardPage,
  time: TimePage,
  settings: SettingsPage,
};

const LAST_PAGE_KEY = "la.lastPage";
const SKIP = new Set(["login", "setup", "invite"]);

/**
 * Opening the app shows the page used last on this device. "Opening" = the start page "/" as the first page of a
 * browser tab (or PWA window) session. Later visits to "/" in the same session stay on the calendar.
 * Returns true while it sends the browser to the last page.
 */
function resumeLastPage(page: string): boolean {
  try {
    const first = !sessionStorage.getItem("la.opened");
    sessionStorage.setItem("la.opened", "1");
    const last = localStorage.getItem(LAST_PAGE_KEY);
    if (first && window.location.pathname === "/" && !window.location.search && last && last !== "/" && /^\/[a-z]+$/.test(last)) {
      window.location.replace(last);
      return true;
    }
    // Only the path: the views inside a page (tabs, modes, filters) keep their own saved choice.
    if (!SKIP.has(page)) localStorage.setItem(LAST_PAGE_KEY, window.location.pathname);
  } catch {}
  return false;
}

const resuming = typeof window !== "undefined" ? { page: "", value: false } : null;

function Content({ page }: { page: string }) {
  const { state, reload } = useStore();
  const [retrying, setRetrying] = useState(false);

  const handleRetry = async () => {
    setRetrying(true);
    try {
      await reload();
    } catch {
      // Error state is stored in context.
    } finally {
      setRetrying(false);
    }
  };

  if (!state.ready) {
    if (state.bootstrapError) {
      return (
        <div className="flex h-dvh items-center justify-center p-4">
          <LoadErrorState
            title={BOOTSTRAP_ERROR_TITLE}
            detail={state.bootstrapError}
            onRetry={handleRetry}
            retrying={retrying}
          />
        </div>
      );
    }
    return (
      <div className="flex h-dvh items-center justify-center text-sm text-muted-foreground">Yükleniyor…</div>
    );
  }
  const Page = PAGES[page] ?? BoardPage;
  return (
    <TaskDialogProvider page={page}>
      <AppShell page={page}>
        <Page />
      </AppShell>
    </TaskDialogProvider>
  );
}

export default function App({ page }: { page: string }) {
  // Once per page load: maybe go to the page used last (see resumeLastPage).
  if (resuming && resuming.page !== page) {
    resuming.page = page;
    resuming.value = resumeLastPage(page);
  }
  if (resuming?.value) return null;
  return (
    <StoreProvider page={page}>
      <TooltipProvider delayDuration={300}>
        <ConfirmProvider>
          <Content page={page} />
        </ConfirmProvider>
        <Toaster position="top-center" richColors closeButton />
      </TooltipProvider>
    </StoreProvider>
  );
}
