import { cloneElement, createElement, type ReactElement } from "react";
import { getReactRoot } from "@decky/ui";
import { t } from "../i18n";
import { PluginIcon } from "../Icons";
import { FILE_MANAGER_ROUTE, openFileManagerHome } from "../utils/openFileManager";
import { isGamepadUi } from "../fileDialog/steamEnv";

export const MENU_ITEM_KEY = "decky-file-manager-steam-menu";
const CONTAINER_NAV_ID = "MainNavMenuContainer";
const AFTER_ROUTE = "/steamweb";
const RETRY_MS = 1000;
const WRAP_MARK = "__deckyFileManagerMenu";
const MAX_FIBERS = 20000;
const MAX_ELEMENTS = 8000;
const MAX_INNER_DEPTH = 6;

type AnyFn = (...args: any[]) => any;
type Fiber = {
  type?: any;
  alternate?: Fiber | null;
  return?: Fiber | null;
  child?: Fiber | null;
  sibling?: Fiber | null;
  memoizedProps?: any;
  stateNode?: any;
  tag?: number;
};

type WrappedFn = AnyFn & { [WRAP_MARK]?: boolean; original?: AnyFn };

let enabled = false;
let timer: ReturnType<typeof setInterval> | null = null;
let lastError: string | null = null;
const patchedFibers: Array<{ fiber: Fiber; original: AnyFn }> = [];
const wrapperCache = new WeakMap<AnyFn, AnyFn>();

export const getMainMenuPinError = () => lastError;

const isClassComponent = (type: unknown): boolean => {
  if (typeof type !== "function") return false;
  const prototype = (type as AnyFn).prototype;
  return Boolean(prototype && typeof prototype === "object" && prototype.isReactComponent);
};

const isWrapped = (type: unknown): type is WrappedFn =>
  typeof type === "function" && Boolean((type as WrappedFn)[WRAP_MARK]);

const originalOf = (type: AnyFn): AnyFn => (isWrapped(type) && type.original ? type.original : type);

const rootFiber = (): Fiber | null => {
  try {
    const root = document.getElementById("root");
    if (root) {
      const fromUi = getReactRoot(root);
      if (fromUi) return fromUi as Fiber;
    }
  } catch {
    /* fall through to a fiber walk */
  }
  try {
    for (const el of Array.from(document.querySelectorAll("*"))) {
      const key = Object.keys(el).find((name) => name.startsWith("__reactFiber") || name.startsWith("__reactContainer"));
      if (!key) continue;
      let fiber = (el as any)[key] as Fiber | undefined;
      for (let n = 0; fiber?.return && n < 1000; n++) fiber = fiber.return;
      if (fiber) return fiber;
    }
  } catch {
    /* Steam UI is unavailable */
  }
  return null;
};

const findFiber = (root: Fiber | null, pred: (fiber: Fiber) => boolean): Fiber | null => {
  if (!root) return null;
  let n = 0;
  const stack: Fiber[] = [root];
  while (stack.length) {
    const fiber = stack.pop();
    if (!fiber || n++ > MAX_FIBERS) continue;
    try {
      if (pred(fiber)) return fiber;
    } catch {
      /* skip a single bad node */
    }
    if (fiber.child) stack.push(fiber.child);
    if (fiber.sibling) stack.push(fiber.sibling);
  }
  return null;
};

const deepFind = (node: unknown, pred: (value: any) => boolean): any => {
  let n = 0;
  const seen = new Set<unknown>();
  const stack: unknown[] = [node];
  while (stack.length) {
    const current = stack.pop();
    if (current == null || n++ > MAX_ELEMENTS) continue;
    try {
      if (pred(current)) return current;
    } catch {
      /* skip */
    }
    if (Array.isArray(current)) {
      for (const child of current) stack.push(child);
      continue;
    }
    if (typeof current === "object") {
      if (seen.has(current)) continue;
      seen.add(current);
      const props = (current as { props?: { children?: unknown } }).props;
      if (props && props.children != null) stack.push(props.children);
    }
  }
  return null;
};

const isMenuItem = (value: any): boolean =>
  Boolean(
    value &&
      typeof value === "object" &&
      value.props &&
      typeof value.props.route === "string" &&
      value.props.label != null &&
      value.type &&
      typeof value.type !== "string",
  );

const isOurItem = (value: any): boolean =>
  value?.key === MENU_ITEM_KEY || value?.props?.route === FILE_MANAGER_ROUTE;

const looksLikeMenuInner = (value: any): boolean => {
  const props = value?.props;
  if (!props || typeof value.type !== "function") return false;
  return props.menuOpen !== undefined || props.loggedIn !== undefined || (props.open !== undefined && props.bLoggedIn !== undefined);
};

const findItemsArray = (tree: unknown): any[] | null => {
  const found = deepFind(tree, (node) => Array.isArray(node) && node.some(isMenuItem));
  return Array.isArray(found) ? found : null;
};

const stripOurItems = (items: any[]) => {
  for (let index = items.length - 1; index >= 0; index--) {
    if (isOurItem(items[index])) items.splice(index, 1);
  }
};

const injectItem = (tree: unknown) => {
  const items = findItemsArray(tree);
  if (!items) return;
  const existing = items.filter(isOurItem);
  if (!enabled) {
    if (existing.length) stripOurItems(items);
    return;
  }
  if (existing.length > 1) {
    let kept = false;
    for (let index = items.length - 1; index >= 0; index--) {
      if (!isOurItem(items[index])) continue;
      if (kept) items.splice(index, 1);
      else kept = true;
    }
    return;
  }
  if (existing.length === 1) return;

  const template = items.find(isMenuItem) as ReactElement | undefined;
  if (!template) return;

  const item = cloneElement(template, {
    key: MENU_ITEM_KEY,
    route: FILE_MANAGER_ROUTE,
    label: t("panel.file_manager"),
    icon: createElement(PluginIcon),
    onActivate: openFileManagerHome,
  } as any);

  const after = items.findIndex((entry) => entry?.props?.route === AFTER_ROUTE);
  if (after >= 0) items.splice(after + 1, 0, item);
  else items.push(item);
};

const walkElements = (node: unknown, visit: (value: any) => void, depth = 0) => {
  if (node == null || depth > MAX_ELEMENTS) return;
  if (Array.isArray(node)) {
    node.forEach((child) => walkElements(child, visit, depth + 1));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  const children = (node as { props?: { children?: unknown } }).props?.children;
  if (children != null) walkElements(children, visit, depth + 1);
};

const wrapInnerRenderers = (tree: unknown, depth: number) => {
  if (depth > MAX_INNER_DEPTH) return;
  walkElements(tree, (node) => {
    if (!looksLikeMenuInner(node) || isWrapped(node.type) || isClassComponent(node.type)) return;
    node.type = wrapperFor(node.type);
  });
};

const wrapperFor = (original: AnyFn): AnyFn => {
  // Keep a foreign wrapper in the chain. Unwrapping it would drop that plugin's entry.
  if (isClassComponent(original)) return original;
  const cached = wrapperCache.get(original);
  if (cached) return cached;

  const wrapped: WrappedFn = function (this: unknown, ...args: any[]) {
    const ret = original.apply(this, args);
    if (ret == null) return ret;
    try {
      wrapInnerRenderers(ret, 0);
      injectItem(ret);
      lastError = null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      console.warn("Decky File Manager: Steam menu injection failed", error);
    }
    return ret;
  };
  wrapped[WRAP_MARK] = true;
  wrapped.original = original;
  Object.defineProperty(wrapped, "name", { value: original.name || "DeckyFileManagerMenu" });
  wrapperCache.set(original, wrapped);
  return wrapped;
};

const rememberPatch = (fiber: Fiber, original: AnyFn) => {
  if (!patchedFibers.some((entry) => entry.fiber === fiber)) patchedFibers.push({ fiber, original });
};

const patchFiber = (fiber: Fiber | null) => {
  if (!fiber || typeof fiber.type !== "function" || isClassComponent(fiber.type)) return;
  if (isWrapped(fiber.type)) {
    rememberPatch(fiber, originalOf(fiber.type));
    if (fiber.alternate && !isWrapped(fiber.alternate.type) && typeof fiber.alternate.type === "function") {
      fiber.alternate.type = fiber.type;
    }
    return;
  }
  const current = fiber.type as AnyFn;
  const wrapped = wrapperFor(current);
  fiber.type = wrapped;
  if (fiber.alternate) fiber.alternate.type = wrapped;
  rememberPatch(fiber, current);
};

const unwrapOurType = (type: unknown): unknown => (isWrapped(type) && type.original ? type.original : type);

const refreshFiber = (fiber: Fiber | null) => {
  // Function menu renderers usually have no stateNode. Update the nearest
  // ancestor that can re-render, and stop there so the parent wrap stays put.
  for (let current = fiber, n = 0; current && n < 12; current = current.return ?? null, n++) {
    try {
      if (typeof current.stateNode?.forceUpdate === "function") {
        current.stateNode.forceUpdate();
        return;
      }
    } catch {
      /* try the next ancestor */
    }
  }
};

const isInnerMenuFiber = (fiber: Fiber): boolean => {
  const props = fiber?.memoizedProps;
  return Boolean(
    props &&
      props.loggedIn !== undefined &&
      props.menuOpen !== undefined &&
      typeof fiber.type === "function" &&
      !isClassComponent(fiber.type),
  );
};

const isLegacyMenuFiber = (fiber: Fiber): boolean => {
  const props = fiber?.memoizedProps;
  return Boolean(
    props &&
      props.bLoggedIn !== undefined &&
      props.open !== undefined &&
      "popup" in props &&
      typeof fiber.type === "function" &&
      !isClassComponent(fiber.type),
  );
};

const findMenuHost = (): Fiber | null => {
  const root = rootFiber();
  if (!root) return null;
  const container = findFiber(root, (fiber) => fiber?.memoizedProps?.navID === CONTAINER_NAV_ID);
  if (!container) return null;

  // Steam builds the rows in the inner loggedIn/menuOpen renderer. The parent
  // does not receive that array, and other plugins already wrap the parent.
  const inner = findFiber(container, isInnerMenuFiber);
  if (inner) return inner;
  return findFiber(container, isLegacyMenuFiber);
};

const tryPatch = () => {
  if (!enabled) return;
  if (typeof document === "undefined") return;
  if ((window as any).SteamUIStore && !isGamepadUi()) return;
  try {
    const host = findMenuHost();
    if (!host) return;
    patchFiber(host);
    lastError = null;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    console.warn("Decky File Manager: could not patch the Steam menu", error);
  }
};

const restorePatches = () => {
  for (const { fiber } of patchedFibers) {
    try {
      fiber.type = unwrapOurType(fiber.type);
      if (fiber.alternate) fiber.alternate.type = unwrapOurType(fiber.alternate.type);
      refreshFiber(fiber);
    } catch {
      /* fiber may already be gone */
    }
  }
  patchedFibers.length = 0;
};

export function enableMainMenuPin(): void {
  enabled = true;
  lastError = null;
  if (!timer) timer = setInterval(tryPatch, RETRY_MS);
  tryPatch();
  refreshFiber(findMenuHost());
}

export function disableMainMenuPin(): void {
  enabled = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  try {
    const host = findMenuHost();
    restorePatches();
    refreshFiber(host);
  } catch (error) {
    console.warn("Decky File Manager: could not remove the Steam menu entry", error);
    restorePatches();
  }
  lastError = null;
}

export function syncMainMenuPin(pinned: boolean): void {
  if (pinned) enableMainMenuPin();
  else disableMainMenuPin();
}
