import { usePathname } from "next/navigation";

/**
 * The public demo lives under /publicdemo and runs the real dashboard pages on
 * simulated data, with no sign-in. These helpers are how the shared pages and the
 * app chrome know they are in it.
 */
export const DEMO_BASE = "/publicdemo";

function isDemoPathname(pathname: string | null | undefined): boolean {
  return pathname === DEMO_BASE || (pathname ?? "").startsWith(`${DEMO_BASE}/`);
}

/** Outside React (the API client): read the address bar. Always false on the server. */
export function isDemoMode(): boolean {
  return typeof window !== "undefined" && isDemoPathname(window.location.pathname);
}

/** In a component: whether the current route is a demo route. */
export function useIsDemo(): boolean {
  return isDemoPathname(usePathname());
}

/** A demo route's path as the equivalent signed-in path ("/publicdemo/sites/x" → "/sites/x"). */
export function stripDemoBase(pathname: string): string {
  if (!isDemoPathname(pathname)) return pathname;
  const rest = pathname.slice(DEMO_BASE.length);
  return rest === "" ? "/dashboard" : rest;
}

/**
 * Map an in-app path to where it lives in the current mode, so links on the shared
 * pages keep a demo visitor inside the demo: "/dashboard" → "/publicdemo",
 * "/sites/x" → "/publicdemo/sites/x". Outside the demo, paths are returned as is.
 */
export function useAppHref(): (path: string) => string {
  const demo = useIsDemo();
  return (path: string) => {
    if (!demo) return path;
    if (path === "/dashboard") return DEMO_BASE;
    return `${DEMO_BASE}${path}`;
  };
}
