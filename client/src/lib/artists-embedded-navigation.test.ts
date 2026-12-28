import { readFileSync } from "node:fs";
import { isValidElement, type ReactElement } from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The current Vitest setup is Node-only (no DOM/test-renderer dependency).
 * Exercise the real page's handlers and JSX with local hook/query doubles.
 * Private components are exposed only in this in-memory test compilation.
 * These are component-contract tests, not browser/lifecycle integration tests.
 */
const source = readFileSync(new URL("../pages/dashboard/Artists.tsx", import.meta.url), "utf8");
type Element = ReactElement<Record<string, any>>;
type Component = (props?: any) => Element;
let hookFrame: { values: any[]; cursor: number } | undefined;
let planTier: string | undefined;
let query = "";
let homeLocation: any;
const navigate = vi.fn();
const upgrade = vi.fn();
const toggleSave = vi.fn();
const browse = vi.fn(() => ({
  data: { artists: [{ id: 42, firstName: "Browse" }], total: 96 }, isLoading: false,
}));
const queryData = (data: any) => ({ useQuery: () => ({ data, isLoading: false }) });
const Link = () => null;
const PremiumGate = () => null;
const ArtistProfile = () => null;
const LocationInput = () => null;
const MessageArtistButton = () => null;
const modules: Record<string, any> = {
  react: {
    useState: (initial: any) => {
      if (!hookFrame) throw new Error("Render a component through driver()");
      const frame = hookFrame;
      const index = frame.cursor++;
      if (!(index in frame.values)) frame.values[index] = initial;
      return [frame.values[index], (next: any) => {
        frame.values[index] = typeof next === "function" ? next(frame.values[index]) : next;
      }];
    },
  },
  "react/jsx-runtime": jsxRuntime,
  wouter: { Link, useLocation: () => ["/enterprise", navigate], useSearch: () => query },
  "lucide-react": new Proxy({}, { get: () => () => null }),
  sonner: { toast: {} },
  "@/components/PremiumGate": { PremiumGate },
  "@/lib/useUpgrade": {
    useUpgrade: () => ({ start: upgrade, pending: false }),
    audienceForPlanTier: (tier: string | undefined) => tier?.startsWith("enterprise_") ? "enterprise" : "client",
    UPGRADE_MONTHLY_LIST_PRICE: { client: "$65/mo", enterprise: "$500/mo" },
  },
  "@/lib/trpc": { trpc: {
    artists: {
      getFeatured: queryData([{ id: 43, firstName: "Featured" }]),
      getAffiliations: queryData([{ id: 7, display: "School" }]),
      getMasterServiceTypes: queryData([{ id: 8, name: "Teacher" }]),
      browse: { useQuery: browse },
      myBrowseLocation: { useQuery: () => ({ data: homeLocation, isLoading: false }) },
    },
    applicants: { myApplicants: queryData([{ id: 1, artistUserId: 44, artistFirstName: "Applied" }]) },
    bookings: { myBookings: queryData([{ id: 2, artistUserId: 45, artistFirstName: "Hired", bookingStatus: "Confirmed" }]) },
    savedArtists: {
      mySaved: queryData([{ artistUserId: 46, artistFirstName: "Favorite" }]),
      toggle: { useMutation: () => ({ mutate: toggleSave }) },
    },
    useUtils: () => ({ savedArtists: { mySaved: { invalidate: vi.fn() } } }),
  } },
  "@/lib/utils": { formatLocation: (value: string) => value },
  "@/_core/hooks/useAuth": { useAuth: () => ({ user: { planTier } }) },
  "@/components/LocationAutocompleteInput": { default: LocationInput },
  "@/components/MessageArtistDialog": { MessageArtistButton },
  "@/pages/dashboard/ArtistProfile": { default: ArtistProfile },
  "@shared/location": { DEFAULT_RADIUS_MILES: 25, RADIUS_OPTIONS: [25, 50] },
};
const compiled = ts.transpileModule(
  `${source}\nexport const testComponents = { Artists, ArtistProfileAction, ArtistCard, MyArtistsTab, FeaturedStrip, BrowseArtistsTab };`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } },
).outputText;
const testModule = { exports: {} as any };
new Function("require", "module", "exports", compiled)((id: string) => {
  if (id in modules) return modules[id];
  throw new Error(`Unexpected import in Artists test: ${id}`);
}, testModule, testModule.exports);
const { Artists, ArtistProfileAction, ArtistCard, MyArtistsTab, FeaturedStrip, BrowseArtistsTab } = testModule.exports.testComponents;

function driver(component: Component, props: any = {}) {
  const frame = { values: [] as any[], cursor: 0 };
  return () => {
    frame.cursor = 0;
    hookFrame = frame;
    try { return component(props); }
    finally { hookFrame = undefined; }
  };
}
function elements(root: any): Element[] {
  if (Array.isArray(root)) return root.flatMap(elements);
  if (!isValidElement(root)) return [];
  const element = root as Element;
  return [element, ...elements(element.props.children)];
}
function find(root: any, type: any): Element {
  const result = elements(root).find(element => element.type === type);
  if (!result) throw new Error(`Missing element: ${String(type)}`);
  return result;
}
function text(root: any): string {
  if (Array.isArray(root)) return root.map(text).join("");
  if (isValidElement(root)) return text((root as Element).props.children);
  return typeof root === "string" || typeof root === "number" ? String(root) : "";
}
function button(root: any, label: string): Element {
  const result = elements(root).find(element => element.type === "button" && text(element).startsWith(label));
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}
function clickEvent() {
  return { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation: vi.fn() };
}
function profileLinks(card: Element) {
  return elements(card).filter(element => element.type === ArtistProfileAction)
    .map(element => driver(ArtistProfileAction, element.props)());
}

beforeEach(() => {
  vi.clearAllMocks();
  planTier = "enterprise_subscription";
  query = "";
  homeLocation = undefined;
});

describe("Artists embedded navigation contracts", () => {
  it.each([true, false])("routes Featured through the gated browse handler (embedded=%s)", embedded => {
    const open = vi.fn();
    const tree = driver(BrowseArtistsTab, { onOpenArtist: embedded ? open : undefined })();
    const featured = driver(FeaturedStrip, find(tree, FeaturedStrip).props)();
    elements(featured).find(element => element.props.onClick)!.props.onClick();
    if (embedded) {
      expect(open).toHaveBeenCalledWith(43);
      expect(navigate).not.toHaveBeenCalled();
    } else {
      expect(navigate).toHaveBeenCalledWith("/app/artists/43");
      expect(open).not.toHaveBeenCalled();
    }
  });

  it.each(["enterprise_on_demand", "enterprise_job_unlock", "client_free", undefined])(
    "does not let Featured or browse bypass the subscription check for %s", tier => {
      planTier = tier;
      const open = vi.fn();
      const tree = driver(BrowseArtistsTab, { onOpenArtist: open })();
      const featured = driver(FeaturedStrip, find(tree, FeaturedStrip).props)();
      elements(featured).find(element => element.props.onClick)!.props.onClick();
      elements(tree).find(element => element.key === "42")!.props.onClick();
      expect(upgrade).toHaveBeenCalledTimes(2);
      expect(upgrade).toHaveBeenCalledWith({ audience: tier?.startsWith("enterprise_") ? "enterprise" : "client" });
      expect(open).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each(["Applied", "Hired", "Favorites"])("threads all %s roster profile links through the embedded callback", filter => {
    const open = vi.fn();
    const render = driver(MyArtistsTab, { onOpenArtist: open });
    button(render(), filter).props.onClick();
    const card = find(render(), ArtistCard);
    expect(card.props.onOpenArtist).toBe(open);
    const links = profileLinks(driver(ArtistCard, card.props)());
    expect(links).toHaveLength(filter === "Favorites" ? 2 : 3);
    for (const link of links) {
      expect(link.type).toBe("button");
      expect(link.props.href).toBeUndefined();
      link.props.onClick({ ...clickEvent(), ctrlKey: true });
      expect(open).toHaveBeenLastCalledWith(card.props.artistUserId);
    }
    expect(navigate).not.toHaveBeenCalled();
  });

  it("leaves all standalone roster links unprevented with their client href", () => {
    const links = profileLinks(driver(ArtistCard, {
      artistUserId: 44, name: "Artist", isSaved: false, onToggleSave: vi.fn(), countLabel: "Applied once",
    })());
    expect(links).toHaveLength(3);
    for (const link of links) {
      expect(link.type).toBe(Link);
      expect(link.props.onClick).toBeUndefined();
      expect(link.props.href).toBe("/app/artists/44");
    }
  });

  it("keeps favorite actions separate from profile actions and omits links without an id", () => {
    const open = vi.fn();
    const save = vi.fn();
    const tree = driver(ArtistCard, { name: "Artist", artistUserId: null, isSaved: false, onToggleSave: save, onOpenArtist: open })();
    expect(profileLinks(tree)).toHaveLength(0);
    elements(tree).find(element => element.props.title === "Save to favorites")!.props.onClick(clickEvent());
    expect(save).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["browse", "my"])("retains the active %s list and its tab while opening and returning", tab => {
    const render = driver(Artists, { embedded: true });
    if (tab === "my") button(render(), "My Artists").props.onClick();
    const tree = render();
    const listType = tab === "browse" ? BrowseArtistsTab : MyArtistsTab;
    const list = find(tree, listType);
    if (tab === "my") expect(find(tree, PremiumGate).props.children.type).toBe(MyArtistsTab);
    expect(find(tree, "div").props.children[0].props.hidden).toBe(false);
    list.props.onOpenArtist(44);
    const profileTree = render();
    const stillMounted = find(profileTree, listType);
    expect(stillMounted.type).toBe(list.type);
    expect(stillMounted.key).toBe(list.key);
    expect(profileTree.props.children[0].props.hidden).toBe(true);
    const profile = find(profileTree, ArtistProfile);
    expect(profile.props.artistId).toBe(44);
    profile.props.onBack();
    const returned = render();
    expect(returned.props.children[0].props.hidden).toBe(false);
    expect(find(returned, listType)).toBeDefined();
    expect(elements(returned).some(element => element.type === ArtistProfile)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("retains changed browse query, role, school, location, radius, page, and view mode", () => {
    const render = driver(BrowseArtistsTab);
    find(render(), "input").props.onChange({ target: { value: "Alex" } });
    button(render(), "Teacher").props.onClick();
    elements(render()).find(element => element.type === "button" && element.key === "7")!.props.onClick();
    find(render(), LocationInput).props.onChange({ formatted: "New York", lat: 40.7, lng: -74 });
    find(render(), "select").props.onChange({ target: { value: "50" } });
    elements(render()).find(element => element.props.title === "List view")!.props.onClick();
    button(render(), "Next").props.onClick();
    const tree = render();
    expect(browse).toHaveBeenLastCalledWith({
      limit: 48, offset: 48, search: "Alex", artistType: "Teacher", affiliationId: 7,
      locationQuery: "New York", locationLat: 40.7, locationLng: -74, radiusMiles: 50,
    }, { enabled: true });
    expect(elements(tree).find(element => element.props.title === "List view")!.props.className).toContain("bg-white");
  });

  it("preserves standalone URL tab navigation and does not intercept roster links", () => {
    query = "tab=my";
    const tree = driver(Artists)();
    expect(find(tree, MyArtistsTab).props.onOpenArtist).toBeUndefined();
    expect(find(tree, PremiumGate)).toBeDefined();
    button(tree, "Browse Artists").props.onClick();
    expect(navigate).toHaveBeenCalledWith("/app/artists");
  });

  it("starts a studio on artists near it, and lets it clear or change that", () => {
    planTier = "client_premium";
    homeLocation = { query: "Friendswood, TX", lat: 29.5, lng: -95.2 };
    const render = driver(BrowseArtistsTab);
    expect(find(render(), LocationInput).props.value).toBe("Friendswood, TX");
    expect(browse).toHaveBeenLastCalledWith(
      expect.objectContaining({ locationQuery: "Friendswood, TX", locationLat: 29.5, locationLng: -95.2 }),
      { enabled: true },
    );
    find(render(), LocationInput).props.onChange({ formatted: "" });
    render();
    expect(browse).toHaveBeenLastCalledWith(expect.objectContaining({ locationLat: undefined }), { enabled: true });
  });

  it("starts enterprise accounts everywhere", () => {
    homeLocation = { query: "Friendswood, TX", lat: 29.5, lng: -95.2 };
    expect(find(driver(BrowseArtistsTab)(), LocationInput).props.value).toBe("");
  });

  it.each(["Grid view", "List view"])("offers Message on every artist in %s, only to subscribers", view => {
    planTier = "client_premium";
    const render = driver(BrowseArtistsTab);
    elements(render()).find(element => element.props.title === view)!.props.onClick();
    expect(find(render(), MessageArtistButton).props).toMatchObject({ artistUserId: 42, stayOnPage: true });
    planTier = "client_on_demand";
    const locked = driver(BrowseArtistsTab)();
    expect(elements(locked).some(element => element.type === MessageArtistButton)).toBe(false);
  });
});
