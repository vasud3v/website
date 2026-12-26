import { createContext, useContext, useEffect, useRef, useState, useCallback, useMemo } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { getSupabase } from "@/lib/supabase";
import { resolveApiPath } from "@/lib/api-base";
import { clearQueryCache } from "@/lib/query-client";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  role: "user" | "moderator" | "admin" | null;
  signIn: (email: string, password: string) => Promise<{ error?: string }>;
  signUp: (
    email: string,
    password: string,
    username?: string,
  ) => Promise<{ error?: string; needsVerification?: boolean }>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<{ error?: string }>;
  signInWithUsername: (username: string, password: string) => Promise<{ error?: string }>;
}

const AuthContext = createContext<AuthContextType | null>(null);

/**
 * Maps raw Supabase auth error messages to friendlier, more actionable text.
 * Returns the original message when no mapping is found.
 */
function friendlyAuthError(raw: string): string {
  const lower = raw.toLowerCase();

  if (lower.includes("error sending confirmation email") || lower.includes("smtp") || lower.includes("email provider")) {
    return "We couldn't send the verification email. The email service is not configured on the server — please contact support or try again later.";
  }
  if (lower.includes("email address not confirmed")) {
    return "Your email hasn't been confirmed yet. Check your inbox for the verification link, or try resetting your password.";
  }
  if (lower.includes("invalid login credentials")) {
    return "Invalid email or password. Please try again.";
  }
  if (lower.includes("user already registered") || lower.includes("already been registered")) {
    return "An account with this email already exists. Try signing in instead.";
  }
  if (lower.includes("password should be at least")) {
    return "Password must be at least 6 characters.";
  }
  if (lower.includes("unable to validate email address")) {
    return "Please enter a valid email address.";
  }
  if (lower.includes("rate limit")) {
    return "Too many attempts — please wait a moment and try again.";
  }
  return raw;
}

async function fetchRole(token: string): Promise<"user" | "moderator" | "admin"> {
  try {
    const res = await fetch(resolveApiPath("/api/user/role"), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { role: string };
      if (
        data.role === "moderator" ||
        data.role === "admin" ||
        data.role === "user"
      ) {
        return data.role;
      }
    }
  } catch {}
  return "user";
}

async function applyPendingUsername(token: string) {
  const pending = localStorage.getItem("pendingUsername");
  if (!pending) return;
  localStorage.removeItem("pendingUsername");
  try {
    await fetch(resolveApiPath("/api/user/profile"), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ username: pending }),
    });
  } catch {}
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [role, setRole] = useState<"user" | "moderator" | "admin" | null>(null);
  const roleGeneration = useRef(0);
  const authUnsubRef = useRef<(() => void) | null>(null);

  const applyRole = useCallback((token: string) => {
    const gen = ++roleGeneration.current;
    setRole(null);
    fetchRole(token).then((r) => {
      if (roleGeneration.current === gen) setRole(r);
    });
  }, []);

  const attachAuthListener = useCallback((sb: Awaited<ReturnType<typeof getSupabase>>) => {
    if (authUnsubRef.current) return;
    const {
      data: { subscription },
    } = sb.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser((prev) => {
        if (!session?.user && !prev) return null;
        if (
          session?.user &&
          prev &&
          session.user.id === prev.id &&
          session.user.updated_at === prev.updated_at
        ) {
          return prev; // Retain identity to prevent effect re-runs on tab switch
        }
        return session?.user ?? null;
      });
      if (session?.access_token) {
        applyRole(session.access_token);
        applyPendingUsername(session.access_token);
      } else {
        setRole(null);
      }
    });
    authUnsubRef.current = () => subscription.unsubscribe();
  }, [applyRole]);

  useEffect(() => {
    // Skip downloading the 208 KB Supabase SDK on mount for anonymous visitors
    // who have no persisted session and aren't landing on an auth callback URL.
    const hasAuthCallback =
      typeof window !== "undefined" &&
      (window.location.pathname.startsWith("/auth/callback") ||
        /[#?&](access_token|refresh_token|code)=/.test(
          window.location.hash + window.location.search,
        ));
    let hasStoredSession = false;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("sb-") && k.endsWith("-auth-token")) {
          hasStoredSession = true;
          break;
        }
      }
    } catch {
      // Storage unavailable — fall through to lazy load.
    }

    if (!hasStoredSession && !hasAuthCallback) {
      setLoading(false);
      return () => {
        authUnsubRef.current?.();
        authUnsubRef.current = null;
        roleGeneration.current++;
      };
    }

    getSupabase()
      .then((sb) => {
        sb.auth
          .getSession()
          .then(({ data: { session } }) => {
            setSession(session);
            setUser(session?.user ?? null);
            if (session?.access_token) {
              applyRole(session.access_token);
              applyPendingUsername(session.access_token);
            }
          })
          .catch(() => {
            setSession(null);
            setUser(null);
          })
          .finally(() => setLoading(false));

        attachAuthListener(sb);
      })
      .catch(() => {
        setLoading(false);
      });

    return () => {
      authUnsubRef.current?.();
      authUnsubRef.current = null;
      roleGeneration.current++;
    };
  }, [applyRole, attachAuthListener]);

  const signIn = useCallback(async (
    email: string,
    password: string,
  ): Promise<{ error?: string }> => {
    const sb = await getSupabase();
    attachAuthListener(sb);
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return { error: friendlyAuthError(error.message) };
    if (data.session?.access_token) {
      setSession(data.session);
      setUser(data.session.user);
      applyRole(data.session.access_token);
      applyPendingUsername(data.session.access_token);
    }
    return {};
  }, [applyRole, attachAuthListener]);

  const signUp = useCallback(async (
    email: string,
    password: string,
    username?: string,
  ): Promise<{ error?: string; needsVerification?: boolean }> => {
    const sb = await getSupabase();
    attachAuthListener(sb);
    const { data, error } = await sb.auth.signUp({
      email,
      password,
      options: { data: { display_name: username, username } },
    });
    if (error) return { error: friendlyAuthError(error.message) };
    if (data.user && !data.session) {
      if (username) localStorage.setItem("pendingUsername", username);
      return { needsVerification: true };
    }
    if (data.session?.access_token) {
      setSession(data.session);
      setUser(data.session.user);
      applyRole(data.session.access_token);
    }
    if (username && data.session?.access_token) {
      try {
        await fetch(resolveApiPath("/api/user/profile"), {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${data.session.access_token}`,
          },
          body: JSON.stringify({ username }),
        });
      } catch {}
    }
    return {};
  }, [applyRole, attachAuthListener]);

  const signOut = useCallback(async () => {
    const sb = await getSupabase();
    await sb.auth.signOut();
    setSession(null);
    setUser(null);
    setRole(null);
    await clearQueryCache();
  }, []);

  const resetPassword = useCallback(async (email: string): Promise<{ error?: string }> => {
    const sb = await getSupabase();
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/auth/callback`,
    });
    if (error) return { error: friendlyAuthError(error.message) };
    return {};
  }, []);

  const signInWithUsername = useCallback(async (
    username: string,
    password: string,
  ): Promise<{ error?: string }> => {
    try {
      const response = await fetch(resolveApiPath("/api/user/username-login"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        session?: { access_token?: string; refresh_token?: string };
      };
      if (!response.ok) {
        return { error: payload.error ?? "Invalid username or password" };
      }
      if (!payload.session?.access_token || !payload.session.refresh_token) {
        return { error: "Sign-in service returned an invalid session" };
      }

      const sb = await getSupabase();
      attachAuthListener(sb);
      const { data, error } = await sb.auth.setSession({
        access_token: payload.session.access_token,
        refresh_token: payload.session.refresh_token,
      });
      if (error || !data.session) {
        return { error: friendlyAuthError(error?.message ?? "Invalid login credentials") };
      }

      setSession(data.session);
      setUser(data.session.user);
      applyRole(data.session.access_token);
      applyPendingUsername(data.session.access_token);
      return {};
    } catch {
      return { error: "Sign-in service temporarily unavailable" };
    }
  }, [applyRole, attachAuthListener]);

  const value = useMemo(
    () => ({ user, session, loading, role, signIn, signInWithUsername, signUp, signOut, resetPassword }),
    [user, session, loading, role, signIn, signInWithUsername, signUp, signOut, resetPassword]
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
