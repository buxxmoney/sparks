import type { ReactNode } from "react";

// The public demo: the customer dashboard on simulated data, open to anyone with
// the link. Kept out of search results; it is shared, not discovered.
export const metadata = {
  title: "Sparks — Live demo",
  description: "Explore the Sparks dashboard on a simulated restaurant group.",
  robots: { index: false, follow: false },
};

export default function DemoLayout({ children }: { children: ReactNode }) {
  return children;
}
