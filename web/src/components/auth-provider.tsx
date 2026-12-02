"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  onAuthStateChanged,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signOut as fbSignOut,
  type User,
} from "firebase/auth";
import { getClientAuth } from "@/lib/firebase/client";

type AuthState = {
  user: User | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthState | null>(null);

// --- Dev-only auto sign-in -------------------------------------------------
// In `next dev` on localhost, skip the login screen by asking the dev-only
// /api/dev/auto-login route for a custom token. `process.env.NODE_ENV` is
// inlined at build time, so none of this runs in a production build, and the
// route itself answers 404 outside local development.
const DEV_AUTO_LOGIN_OFF_KEY = "vc-tower:dev-auto-login-off";
const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

function devAutoLoginEnabled(): boolean {
  if (process.env.NODE_ENV !== "development") return false;
  if (typeof window === "undefined") return false;
  if (!LOCAL_HOSTNAMES.includes(window.location.hostname)) return false;
  try {
    // Set by an explicit sign-out so the login page stays usable in this tab.
    return window.sessionStorage.getItem(DEV_AUTO_LOGIN_OFF_KEY) !== "1";
  } catch {
    return true;
  }
}

function setDevAutoLoginOff(off: boolean) {
  if (process.env.NODE_ENV !== "development") return;
  try {
    if (off) window.sessionStorage.setItem(DEV_AUTO_LOGIN_OFF_KEY, "1");
    else window.sessionStorage.removeItem(DEV_AUTO_LOGIN_OFF_KEY);
  } catch {
    // sessionStorage unavailable — nothing to remember.
  }
}

async function devAutoLogin(): Promise<boolean> {
  try {
    const res = await fetch("/api/dev/auto-login", { method: "POST", cache: "no-store" });
    if (!res.ok) return false;
    const { token } = (await res.json()) as { token?: string };
    if (!token) return false;
    await signInWithCustomToken(getClientAuth(), token);
    return true;
  } catch {
    return false;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const auth = getClientAuth();
    let cancelled = false;
    let triedDevAutoLogin = false;
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!u && !triedDevAutoLogin && devAutoLoginEnabled()) {
        // Stay in "loading" while the dev auto sign-in runs. On success this
        // listener fires again with the user; on failure fall back to /login.
        triedDevAutoLogin = true;
        void devAutoLogin().then((ok) => {
          if (!ok && !cancelled) {
            setUser(null);
            setLoading(false);
          }
        });
        return;
      }
      setUser(u);
      setLoading(false);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      user,
      loading,
      signIn: async (email, password) => {
        const auth = getClientAuth();
        await signInWithEmailAndPassword(auth, email, password);
        setDevAutoLoginOff(false);
      },
      signOut: async () => {
        // Dev only: don't immediately auto sign-in again after signing out.
        setDevAutoLoginOff(true);
        await fbSignOut(getClientAuth());
      },
    }),
    [user, loading],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
