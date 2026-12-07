import { useEffect, useState } from "react";
import { DEMO_USER } from "./demo/data";
import { useIsDemo } from "./demo/mode";

export interface Session {
  user: {
    id: string;
    email: string;
    name?: string;
  };
  session: {
    id: string;
    expiresAt: string;
  };
}

// The public demo's stand-in session: no sign-in, and no request to the auth API.
const DEMO_SESSION: Session = {
  user: { id: DEMO_USER.id, email: DEMO_USER.email, name: DEMO_USER.name },
  session: { id: "demo-session", expiresAt: "2099-01-01T00:00:00.000Z" },
};

export function useSession() {
  const demo = useIsDemo();
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (demo) {
      setSession(DEMO_SESSION);
      setError(null);
      setLoading(false);
      return;
    }
    // Leaving the demo for a real page: drop the stand-in before asking the API.
    setSession(null);
    setLoading(true);
    const fetchSession = async () => {
      try {
        const response = await fetch(
          `${process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001"}/api/auth/get-session`,
          {
            credentials: "include",
          },
        );

        if (response.ok) {
          const data = await response.json();
          setSession(data);
        } else {
          setSession(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to fetch session");
        setSession(null);
      } finally {
        setLoading(false);
      }
    };

    fetchSession();
  }, [demo]);

  return { session, loading, error };
}
