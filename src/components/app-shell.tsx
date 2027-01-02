"use client";
import { Suspense } from "react";
import { RouteProgress } from "./motion";
import { StockInIcon, StockOutIcon } from "@/components/icons";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { startTransition, useEffect, useState } from "react";
import clsx from "clsx";
import {
  LayoutDashboard, Boxes, FileBarChart, History, AlertTriangle, Tags, Truck, Users, Settings, Ruler, LogOut, Menu, ArchiveRestore,
  HardHat, ChartPie, ClipboardCheck, Mail, Bell, ShieldCheck, X, RefreshCcw, CalendarClock,
} from "@/components/hand-icons";
import { ActivityProvider, BellButton, UnreadBadge } from "./activity-bell";
import { BusinessBanner } from "./business-banner";
import { useApp } from "./app-context";
import { PalmMark, VelvetWordmark } from "./logo";
import { ThemeToggle } from "./theme-toggle";
import { EMAIL_ON } from "@/lib/email-switch";
import { switchAccountAction } from "@/app/actions/switch-account";
import { StockDialogProvider } from "./stock-dialog";
import { api } from "@/lib/client";
import { ROLE_LABELS, type Action } from "@/lib/permissions";

export type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }>; perm?: Action; match?: string[]; adminOnly?: boolean; hint?: string; keywords?: string[] };

const MAIN: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, hint: "Today at a glance", keywords: ["home"] },
  { href: "/inventory", label: "Inventory", icon: Boxes, match: ["/inventory", "/items"], hint: "Every item, price and photo", keywords: ["items", "products"] },
  { href: "/stock-in", label: "Stock In", icon: StockInIcon, perm: "stock.in", hint: "Record stock received", keywords: ["receive", "purchase"] },
  { href: "/stock-out", label: "Stock Out", icon: StockOutIcon, perm: "stock.out", hint: "Record stock used or taken", keywords: ["issue", "usage"] },
  { href: "/input", label: "Input", icon: ClipboardCheck, perm: "stock.in", hint: "Add stock already in the store (not counted as Stock In)", keywords: ["opening", "opening stock", "input", "existing stock"] },
  { href: "/transactions", label: "Transactions", icon: History, perm: "page.transactions", hint: "Every stock in and out", keywords: ["history", "ledger"] },
  { href: "/low-stock", label: "Low Stock", icon: AlertTriangle, perm: "page.low_stock", hint: "What needs restocking", keywords: ["out of stock", "reorder"] },
  { href: "/expiry", label: "Expiry", icon: CalendarClock, perm: "page.low_stock", hint: "Expired and expiring stock", keywords: ["expiry", "expired", "best before", "date"] },
  { href: "/stock-count", label: "Stock Count", icon: ClipboardCheck, perm: "stock.count", hint: "Count shelves and fix differences" },
];
const REPORTS: NavItem[] = [
  { href: "/reports", label: "Reports", icon: FileBarChart, perm: "page.reports", hint: "Daily, monthly and movement reports", keywords: ["pdf", "movement"] },
  { href: "/reports/history", label: "Report History", icon: ArchiveRestore, perm: "page.report_history", hint: "Saved and automatic reports" },
  { href: "/audit", label: "Audit & Analytics", icon: ChartPie, perm: "audit.view", hint: "Spending, usage and trends", keywords: ["analysis"] },
  ...(EMAIL_ON ? [{ href: "/mail", label: "Send Email", icon: Mail, perm: "mail.send" as Action, hint: "Email reports and messages", keywords: ["mail"] }] : []),
  { href: "/activity", label: "Activity", icon: Bell, hint: "What everyone has been doing", keywords: ["notifications"] },
];
const SETUP: NavItem[] = [
  { href: "/categories", label: "Categories", icon: Tags, perm: "page.setup", hint: "Group your items" },
  { href: "/suppliers", label: "Suppliers", icon: Truck, perm: "page.setup", hint: "Where stock comes from" },
  { href: "/workers", label: "Workers", icon: HardHat, perm: "page.setup", hint: "Who takes stock out", keywords: ["staff"] },
  { href: "/units", label: "Units", icon: Ruler, perm: "page.setup", hint: "Measuring units and conversions" },
  { href: "/users", label: "Users", icon: Users, perm: "users.manage", hint: "Logins and permissions", keywords: ["accounts", "staff"] },
  { href: "/settings", label: "Store Settings", icon: Settings, perm: "settings.write", hint: "Name, currency and automatic reports" },
  { href: "/isura", label: "Palm Store admin", icon: ShieldCheck, adminOnly: true, hint: "Businesses and subscriptions", keywords: ["isura", "billing"] },
];

const BOTTOM: NavItem[] = [
  { href: "/dashboard", label: "Home", icon: LayoutDashboard },
  { href: "/inventory", label: "Inventory", icon: Boxes, match: ["/inventory", "/items"] },
  { href: "/stock-in", label: "Stock In", icon: StockInIcon, perm: "stock.in" },
  { href: "/stock-out", label: "Stock Out", icon: StockOutIcon, perm: "stock.out" },
  { href: "/reports", label: "Reports", icon: FileBarChart, perm: "page.reports" },
];

function isActive(pathname: string, item: NavItem) {
  const roots = item.match ?? [item.href];
  return roots.some((r) => (r === "/reports" ? pathname === "/reports" : pathname === r || pathname.startsWith(r + "/")));
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [drawer, setDrawer] = useState(false);
  const app = useApp();
  useEffect(() => setDrawer(false), [pathname]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawer(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  const nav = (
    <SidebarNav pathname={pathname} />
  );

  return (
    <ActivityProvider>
    <div className="min-h-dvh lg:pl-[17.5rem]">
      {/* Desktop sidebar: a floating white panel */}
      <aside className="fixed inset-y-3 left-3 z-30 hidden w-64 flex-col overflow-hidden rounded-[28px] bg-paper text-ink shadow-[0_20px_50px_-30px_rgb(0_0_0/0.35)] ring-1 ring-black/[0.06] lg:flex">
        <div className="relative flex h-full flex-col">{nav}</div>
      </aside>

      {/* Mobile top bar */}
      <header className="glass-strong sticky top-2 z-30 mx-3 mt-2 flex h-14 items-center justify-between rounded-full pl-5 pr-2 lg:hidden">
        <Link href="/dashboard" className="flex items-center" aria-label={app.storeName}>
          <VelvetWordmark className="h-6 w-auto" tagline={false} title={app.storeName} />
        </Link>
        <div className="flex items-center gap-2">
          <BellButton />
          <button onClick={() => setDrawer(true)} className="flex size-10 items-center justify-center rounded-full bg-burgundy text-white transition active:scale-90" aria-label="Open menu">
            <Menu className="size-5" />
          </button>
        </div>
      </header>

      {/* Mobile menu: a white panel that slides in from the right */}
      {drawer && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <div className="finder-fade absolute inset-0 bg-black/30 backdrop-blur-[3px]" onClick={() => setDrawer(false)} />
          <aside className="menu-slide absolute inset-y-2 right-2 flex w-[19rem] max-w-[88vw] flex-col overflow-hidden rounded-[28px] bg-paper text-ink shadow-[0_30px_70px_-30px_rgb(0_0_0/0.5)]">
            <button onClick={() => setDrawer(false)} className="absolute right-3 top-3 z-10 flex size-9 items-center justify-center rounded-full bg-black/[0.05] transition hover:rotate-90 hover:bg-burgundy hover:text-white active:scale-90" aria-label="Close menu">
              <X className="size-4" />
            </button>
            {nav}
          </aside>
        </div>
      )}

      <Suspense fallback={null}><RouteProgress /></Suspense>
      <main className="mx-auto w-full max-w-7xl px-4 pb-32 pt-6 sm:px-6 lg:px-8 lg:pb-10 lg:pt-9">
        <BusinessBanner />
        <StockDialogProvider><div key={pathname} className="page-enter">{children}</div></StockDialogProvider>
      </main>

      {/* Mobile bottom navigation */}
      <nav className="glass-strong fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 grid rounded-full px-1 py-1 lg:hidden" style={{ gridTemplateColumns: `repeat(${BOTTOM.filter((i) => !i.perm || app.can(i.perm)).length}, minmax(0, 1fr))` }} aria-label="Quick navigation">
        {BOTTOM.filter((i) => !i.perm || app.can(i.perm)).map((item) => {
          const active = isActive(pathname, item);
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={clsx("flex flex-col items-center gap-0.5 rounded-full py-1.5 text-[11px] font-semibold transition-all duration-200 active:scale-90", active ? "nav-active bg-gradient-to-br from-burgundy to-claret text-white shadow-md" : "text-muted hover:text-ink")}
              aria-current={active ? "page" : undefined}
            >
              <span className="flex h-6 items-center justify-center">
                <Icon className="size-5" />
              </span>
              {item.label}
            </Link>
          );
        })}
      </nav>
    </div>
    </ActivityProvider>
  );
}

function SidebarNav({ pathname }: { pathname: string }) {
  const app = useApp();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const logout = async () => {
    setBusy(true);
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
    router.refresh();
  };
  const group = (label: string, items: NavItem[]) => {
    const visible = items.filter((i) => (!i.perm || app.can(i.perm)) && (!i.adminOnly || app.user.is_platform_admin));
    if (!visible.length) return null;
    return (
      <div className="mt-5">
        <p className="font-nav px-3 pb-1.5 text-[12px] font-bold uppercase tracking-[0.12em] text-ink/45">{label}</p>
        <ul className="space-y-0.5">
          {visible.map((item) => {
            const active = isActive(pathname, item);
            const Icon = item.icon;
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={clsx(
                    "font-nav group flex items-center gap-3 rounded-full px-3.5 py-2 text-[16px] font-medium transition-all duration-200",
                    active ? "bg-burgundy text-white shadow-[0_10px_22px_-12px_rgb(0_0_0/0.7)]" : "text-ink/70 hover:translate-x-1 hover:bg-black/[0.05] hover:text-ink",
                  )}
                >
                  <Icon className="size-[18px] transition-transform duration-200 group-hover:scale-110" />
                  {item.label}
                  {item.href === "/activity" && !active ? <UnreadBadge className="ml-auto" /> : active && <span className="ml-auto size-1.5 rounded-full bg-gold" aria-hidden />}
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };
  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-5">
      <Link href="/dashboard" className="mt-2 block px-3" aria-label={app.storeName}>
        <VelvetWordmark className="h-auto w-full max-w-[210px]" tagline={false} title={app.storeName} />
      </Link>
      {group("Daily work", MAIN)}
      {group("Reports", REPORTS)}
      {group("Setup", SETUP)}
      <div className="mt-auto rounded-3xl bg-black/[0.04] px-4 py-3">
        <p className="truncate text-sm font-semibold">{app.user.name}</p>
        <p className="truncate text-xs text-ink/50">{ROLE_LABELS[app.user.role]} · {app.storeName}</p>
        <AccountSwitcher />
        <ThemeToggle className="mt-3" />
        <div className="mt-3 flex items-center justify-between gap-2">
          <Link href="/profile" className="text-sm font-semibold text-ink underline-offset-2 hover:underline" data-testid="edit-profile">Edit profile</Link>
          <button onClick={logout} disabled={busy} className="flex items-center gap-2 text-sm font-medium text-ink/70 hover:text-ink">
            <LogOut className="size-4" /> Sign out
          </button>
        </div>
      </div>
    </div>
  );
}

/** Quick switch to the other businesses' accounts this person has linked (from Edit profile). */
function AccountSwitcher() {
  const app = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Once the new account has loaded, clear the "Switching…" state (this part of the page stays mounted).
  useEffect(() => { setBusy(null); setError(null); }, [app.user.id, app.storeName]);
  if (!app.linked.length) return null;
  const go = (id: string) => {
    setBusy(id);
    setError(null);
    // One round trip: the server action swaps the session and sends back the new dashboard in the same response.
    startTransition(async () => {
      let r: { error: string } | undefined;
      try {
        r = await switchAccountAction(id);
      } catch (e) {
        // The server's "go to the dashboard" arrives as a special error; it's the switch working, not a failure.
        if (String((e as { digest?: string })?.digest ?? (e as Error)?.message ?? "").startsWith("NEXT_REDIRECT")) return;
        r = { error: "Couldn't switch account. Check your connection and try again." };
      }
      if (r && "error" in r) { setError(r.error); setBusy(null); }
    });
  };
  const switching = app.linked.find((a) => a.id === busy);
  return (
    <div className="mt-3 border-t border-black/10 pt-2" data-testid="account-switcher">
      <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink/40">Switch account</p>
      <ul className="mt-1 space-y-0.5">
        {app.linked.map((a) => (
          <li key={a.id}>
            <button
              type="button"
              onClick={() => go(a.id)}
              disabled={busy !== null}
              className="flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-left text-sm hover:bg-black/[0.05] disabled:opacity-60"
              data-testid="switch-account"
            >
              <RefreshCcw className="size-4 shrink-0 text-ink/50" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{a.business}</span>
                <span className="block truncate text-xs text-ink/50">{busy === a.id ? "Switching…" : a.name}{a.locked ? " · paused" : ""}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="mt-1 text-xs text-red-700">{error}</p>}
      {switching && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-canvas/70 backdrop-blur-sm" role="status" aria-live="polite">
          <div className="pop-in flex items-center gap-3 rounded-3xl bg-paper px-5 py-4 shadow-[0_20px_50px_-20px_rgb(0_0_0/0.45)] ring-1 ring-kraft">
            <PalmMark className="velvy-bob size-10" />
            <div>
              <p className="text-sm font-semibold">Switching to {switching.business}</p>
              <p className="text-xs text-muted">{switching.name}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
