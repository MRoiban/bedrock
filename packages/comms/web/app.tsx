import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "bedrock/client";
import { BedrockProvider } from "bedrock/react";
import {
  AppShell, Icon, SignInGate, Sidebar, SidebarContent, SidebarGroup, SidebarGroupContent, SidebarMenu, SidebarMenuButton,
  SidebarMenuItem, SidebarProvider, ToastProvider, UserMenu,
} from "@bedrock/ui";
import "@bedrock/ui/styles.css";
import "./styles.css";
import type pebble from "../pebble";
import { Clients } from "./clients";
import { People } from "./people";
import { Messages, MessageSheet } from "./messages";
import { Overview } from "./overview";
import { Settings } from "./settings";

const client = createClient<typeof pebble>();
const PAGES = [
  { id: "overview", label: "Overview", icon: "pulse" },
  { id: "messages", label: "Messages", icon: "mail" },
  { id: "clients", label: "Clients", icon: "plug" },
  { id: "people", label: "People", icon: "account" },
  { id: "settings", label: "Settings", icon: "settings-gear" },
] as const;
type Page = (typeof PAGES)[number]["id"];

// The hash keeps the current page across reloads (including Bedrock's stale-tab reloads).
const fromHash = (): Page => location.hash === "#destinations" ? "people"
  : PAGES.find(page => `#${page.id}` === location.hash)?.id ?? "overview";

function Dashboard() {
  const [page, setPage] = useState<Page>(fromHash);
  const [openMessage, setOpenMessage] = useState<string | null>(null);
  useEffect(() => { const sync = () => { setPage(fromHash()); setOpenMessage(null); }; addEventListener("hashchange", sync); return () => removeEventListener("hashchange", sync); }, []);
  // On phones the nav is a horizontally scrolling tab bar; keep the current tab visible.
  useEffect(() => { document.querySelector(".comms-sidebar [data-active=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [page]);
  return <SidebarProvider collapsible="none">
    <div className="comms-layout">
      <Sidebar className="comms-sidebar"><SidebarContent><SidebarGroup><SidebarGroupContent><SidebarMenu>
        {PAGES.map(item => <SidebarMenuItem key={item.id}>
          <SidebarMenuButton isActive={page === item.id} onClick={() => { location.hash = item.id; }}><Icon name={item.icon} /> {item.label}</SidebarMenuButton>
        </SidebarMenuItem>)}
      </SidebarMenu></SidebarGroupContent></SidebarGroup></SidebarContent></Sidebar>
      <section className="comms-main">
        <h1 className="comms-title">{PAGES.find(item => item.id === page)!.label}</h1>
        {page === "overview" && <Overview onOpenMessage={setOpenMessage} />}
        {page === "messages" && <Messages onOpenMessage={setOpenMessage} />}
        {page === "clients" && <Clients />}
        {page === "people" && <People />}
        {page === "settings" && <Settings />}
      </section>
    </div>
    <MessageSheet id={openMessage} onClose={() => setOpenMessage(null)} />
  </SidebarProvider>;
}

createRoot(document.getElementById("root")!).render(
  <BedrockProvider client={client}><ToastProvider>
    <AppShell name="comms" userMenu={<UserMenu client={client} />}><SignInGate client={client}><Dashboard /></SignInGate></AppShell>
  </ToastProvider></BedrockProvider>,
);
