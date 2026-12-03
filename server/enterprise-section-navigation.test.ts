import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const source = readFileSync(path.join(root, "client/src/pages/Enterprise.tsx"), "utf8");
const ast = ts.createSourceFile("Enterprise.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

// Execute the real page/Sidebar bodies, without importing any API clients or
// child pages. No DOM test runner is installed; effects deliberately never run.
const names = ["Enterprise", "Sidebar"];
const declarations = names.map((name) => {
  const declaration = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration) throw new Error(`Missing ${name} component`);
  return declaration.getText(ast).replace(/^export default /, "");
});
const compiled = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 },
}).outputText;

type Element = { type: unknown; props: Record<string, any> };
function element(type: unknown, props: Record<string, any> | null, ...children: unknown[]): Element {
  return { type, props: { ...props, children } };
}
function descendants(node: any): Element[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  return [node, ...descendants(node.props.children)];
}

function page(start: string) {
  let url = new URL(start, "https://example.test");
  let state: any[] = [];
  let cursor = 0;
  const calls: string[] = [];
  const navigate = (to: string) => {
    calls.push(to);
    url = new URL(to, url);
  };
  const childNames = [
    "Messages", "MasterView", "JobDetailView", "Artists", "Bookings",
    "CompanyPage", "SubLists", "EnterpriseBillingSettings", "Link",
    "LayoutDashboard", "Users", "MessageSquare", "LogOut",
  ];
  const children = Object.fromEntries(childNames.map((name) => [name, name]));
  const context = {
    ...children,
    React: { createElement: element },
    URLSearchParams,
    ENTERPRISE_DEFAULT_ROLE: "Dance Competition Staff",
    ENTERPRISE_PRIORITY_ROLES: ["Dance Competition Staff", "Judge"],
    useAuth: () => ({ user: { id: 1 }, loading: false, logout: () => {} }),
    useLocation: () => [url.pathname, navigate],
    useSearch: () => url.search.slice(1),
    useState: (initial: any) => {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      return [state[index], (value: any) => { state[index] = value; }];
    },
    useRef: () => ({ current: false }),
    useEffect: () => {},
    trpc: {
      useUtils: () => ({}),
      artswrkUsers: { getById: { useQuery: () => ({ data: null }) } },
      enterprise: { verifyJobUnlock: { useMutation: () => ({}) } },
    },
  };
  const components = runInNewContext(`${compiled}\n({ Enterprise, Sidebar });`, context);
  const render = () => {
    cursor = 0;
    // These are the existing App.tsx entry props, not new routes.
    const props = url.pathname === "/app/messages" ? { initialSection: "messages" }
      : /^\/enterprise\/\d+$/.test(url.pathname) ? { initialJobId: Number(url.pathname.split("/").pop()) }
      : {};
    return descendants(components.Enterprise(props));
  };
  return {
    calls,
    render,
    remount: () => { state = []; return render(); },
    visit: navigate,
    current: () => `${url.pathname}${url.search}`,
    sidebar: () => render().find((node) => node.type === components.Sidebar)!,
    content: (name: string) => render().find((node) => node.type === name),
    click: (label: string) => {
      const sidebar = render().find((node) => node.type === components.Sidebar)!;
      const button = descendants(components.Sidebar(sidebar.props)).find(
        (node) => node.type === "button" && node.props.children.includes(label),
      );
      if (!button) throw new Error(`Missing sidebar item: ${label}`);
      button.props.onClick();
    },
  };
}

describe("Enterprise section navigation across route remounts", () => {
  it.each(["/app", "/app/messages", "/enterprise", "/enterprise/123"])(
    "preserves Browse Artists selected from %s, including after remount",
    (entry) => {
      const view = page(entry);
      view.click("Browse Artists");
      expect(view.current()).toBe("/enterprise?section=artists");
      view.remount();
      expect(view.sidebar().props.activeSection).toBe("artists");
      expect(view.content("Artists")?.props).toMatchObject({
        embedded: true,
        defaultRole: "Dance Competition Staff",
        priorityRoles: ["Dance Competition Staff", "Judge"],
      });
      expect(view.content("MasterView")).toBeUndefined();
      view.click("Dashboard");
      expect(view.current()).toBe("/enterprise");
      expect(view.sidebar().props.activeSection).toBe("dashboard");
      expect(view.content("MasterView")).toBeDefined();
    },
  );

  it("clears an open job when switching to Browse Artists", () => {
    const view = page("/enterprise/123");
    expect(view.content("MasterView")?.props.initialJobId).toBe(123);
    view.content("MasterView")!.props.onSelectJob({ id: 123 });
    expect(view.content("JobDetailView")?.props.job.id).toBe(123);
    view.click("Browse Artists");
    expect(view.content("JobDetailView")).toBeUndefined();
    expect(view.content("Artists")).toBeDefined();
    view.click("Dashboard");
    expect(view.content("JobDetailView")).toBeUndefined();
    expect(view.content("MasterView")?.props.initialJobId).toBeUndefined();
  });

  it("keeps Messages on its existing canonical route and lets Dashboard leave it", () => {
    const view = page("/enterprise?section=artists");
    view.click("Messages");
    expect(view.current()).toBe("/app/messages");
    view.remount();
    expect(view.sidebar().props.activeSection).toBe("messages");
    expect(view.content("Messages")).toBeDefined();
    view.click("Dashboard");
    view.remount();
    expect(view.sidebar().props.activeSection).toBe("dashboard");
    expect(view.content("MasterView")).toBeDefined();
  });

  it("derives the section on same-path query changes (back/forward or reload)", () => {
    const view = page("/enterprise?section=artists");
    expect(view.content("Artists")).toBeDefined();
    view.visit("/enterprise");
    expect(view.content("MasterView")).toBeDefined();
    view.visit("/enterprise?section=artists");
    expect(view.content("Artists")).toBeDefined();
    view.remount();
    expect(view.content("Artists")).toBeDefined();
  });

  it.each(["/enterprise?section=unknown", "/enterprise/123?section=artists", "/app?section=artists"])(
    "does not override the dashboard/job entry at %s",
    (entry) => {
      const view = page(entry);
      expect(view.sidebar().props.activeSection).toBe("dashboard");
      expect(view.content("MasterView")).toBeDefined();
    },
  );

  it("keeps the existing job Back action on the dashboard base route", () => {
    const view = page("/enterprise/123");
    view.content("MasterView")!.props.onSelectJob({ id: 123 });
    view.content("JobDetailView")!.props.onBack();
    expect(view.current()).toBe("/enterprise");
    expect(view.content("MasterView")).toBeDefined();
  });
});
