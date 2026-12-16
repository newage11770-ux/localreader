/**
 * LocalReader Studio — Lightweight Supabase Google OAuth & 50-Student Beta Gate
 *
 * - Local PC bypass: When /api/auth/config returns enabled: false (SUPABASE_URL unset),
 *   this module stays completely inert (zero CDN load, zero login UI).
 * - Cloud mode: Loads @supabase/supabase-js v2 from CDN, enforces Google Sign-In,
 *   guards against embedded mobile in-app browsers (WhatsApp, Instagram, Facebook,
 *   TikTok, LinkedIn) that Google OAuth blocks with 403 disallowed_useragent, and
 *   verifies beta spot / waitlist status via POST /api/auth/register.
 */
(function (global) {
  "use strict";

  const SUPABASE_CDN_URLS = [
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js",
    "https://unpkg.com/@supabase/supabase-js@2/dist/umd/supabase.min.js",
  ];

  let authConfig = {
    enabled: false,
    supabase_url: "",
    supabase_anon_key: "",
    max_beta_users: 50,
  };
  let supabaseClient = null;
  let currentSession = null;
  let authState = {
    enabled: false,
    approved: true,
    status: "approved",
    is_admin: false,
    user: null,
    beta_count: 0,
    max_beta_users: 50,
  };
  let sdkLoadPromise = null;
  let uiBound = false;
  let authListeners = [];

  function detectInAppBrowser(uaOverride) {
    const ua = uaOverride || (typeof navigator !== "undefined" && navigator.userAgent) || "";
    const checks = [
      { re: /WhatsApp/i, label: "WhatsApp" },
      { re: /Instagram/i, label: "Instagram" },
      { re: /FBAN|FBAV|FB_IAB|FBIOS|Messenger/i, label: "Facebook / Messenger" },
      { re: /TikTok|BytedanceWebview|musical_ly|Trill/i, label: "TikTok" },
      { re: /LinkedInApp/i, label: "LinkedIn" },
      { re: /Snapchat/i, label: "Snapchat" },
      { re: /Line\//i, label: "LINE" },
      { re: /Twitter/i, label: "X / Twitter" },
      { re: /MicroMessenger/i, label: "WeChat" },
      { re: /; wv\)/i, label: "In-App Browser" },
    ];
    for (const item of checks) {
      if (item.re.test(ua)) {
        return { isInApp: true, label: item.label };
      }
    }
    return { isInApp: false, label: "" };
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = () => resolve();
      s.onerror = () => {
        s.remove();
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(s);
    });
  }

  async function loadSupabaseSdk() {
    if (global.supabase && typeof global.supabase.createClient === "function") {
      return global.supabase;
    }
    if (sdkLoadPromise) return sdkLoadPromise;

    sdkLoadPromise = (async () => {
      let lastErr = null;
      for (const url of SUPABASE_CDN_URLS) {
        try {
          await loadScript(url);
          if (global.supabase && typeof global.supabase.createClient === "function") {
            return global.supabase;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      sdkLoadPromise = null;
      throw lastErr || new Error("Could not load Supabase authentication library.");
    })();

    return sdkLoadPromise;
  }

  async function fetchConfig() {
    try {
      const res = await fetch("/api/auth/config", { cache: "no-store" });
      if (!res.ok) return authConfig;
      const data = await res.json();
      authConfig = {
        enabled: Boolean(data.enabled),
        supabase_url: data.supabase_url || "",
        supabase_anon_key: data.supabase_anon_key || "",
        max_beta_users: Number(data.max_beta_users) || 50,
      };
    } catch (_err) {
      // If config endpoint fails offline, default safely to non-blocking local mode
      authConfig.enabled = false;
    }
    return authConfig;
  }

  async function createClientFromConfig(cfg) {
    const sdk = await loadSupabaseSdk();
    return sdk.createClient(cfg.supabase_url, cfg.supabase_anon_key, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: "pkce",
      },
    });
  }

  async function copyLinkToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_err) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (_e) {}
      ta.remove();
      return ok;
    }
  }

  function cleanOAuthParamsFromUrl() {
    try {
      const url = new URL(window.location.href);
      const oauthQueryKeys = ["code", "error", "error_code", "error_description", "state"];
      let changed = false;
      for (const k of oauthQueryKeys) {
        if (url.searchParams.has(k)) {
          url.searchParams.delete(k);
          changed = true;
        }
      }
      if (
        url.hash &&
        /access_token=|refresh_token=|error_description=|provider_token=/.test(url.hash)
      ) {
        url.hash = "";
        changed = true;
      }
      if (changed) {
        const clean = url.pathname + (url.searchParams.toString() ? "?" + url.searchParams.toString() : "");
        window.history.replaceState({}, document.title, clean);
      }
    } catch (_err) {}
  }

  function readOAuthErrorFromUrl() {
    try {
      const url = new URL(window.location.href);
      const qErr = url.searchParams.get("error_description") || url.searchParams.get("error");
      if (qErr) return decodeURIComponent(qErr.replace(/\+/g, " "));
      if (url.hash && url.hash.includes("error")) {
        const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
        const hErr = hashParams.get("error_description") || hashParams.get("error");
        if (hErr) return decodeURIComponent(hErr.replace(/\+/g, " "));
      }
    } catch (_err) {}
    return "";
  }

  // ==================== GATE & ACCOUNT UI HELPERS ====================

  function getEls() {
    return {
      gate: document.getElementById("auth-gate"),
      loadingCard: document.getElementById("auth-loading-card"),
      signinCard: document.getElementById("auth-signin-card"),
      waitlistCard: document.getElementById("auth-waitlist-card"),
      inAppBanner: document.getElementById("inapp-browser-banner"),
      inAppAppName: document.getElementById("inapp-browser-name"),
      copyInAppBtn: document.getElementById("btn-copy-inapp-link"),
      googleBtn: document.getElementById("btn-google-signin"),
      signinError: document.getElementById("auth-signin-error"),
      betaSpotsHint: document.getElementById("auth-beta-hint"),
      waitlistTitle: document.getElementById("waitlist-title"),
      waitlistEmail: document.getElementById("waitlist-email"),
      waitlistSignoutBtn: document.getElementById("btn-waitlist-signout"),
      // Header / Studio Strip Account UI
      accountBar: document.getElementById("user-account-bar"),
      userAvatar: document.getElementById("user-avatar"),
      userInitials: document.getElementById("user-initials"),
      userEmailText: document.getElementById("user-email-text"),
      signOutBtn: document.getElementById("btn-sign-out"),
      adminLinkHeader: document.getElementById("btn-admin-dashboard"),
      adminLinkDrawer: document.getElementById("btn-admin-dashboard-drawer"),
    };
  }

  function showAuthError(msg) {
    const { signinError } = getEls();
    if (!signinError) return;
    if (msg) {
      signinError.textContent = msg;
      signinError.classList.remove("hidden");
    } else {
      signinError.textContent = "";
      signinError.classList.add("hidden");
    }
  }

  function showGateScreen(screenName) {
    const els = getEls();
    if (!els.gate) return;

    if (screenName === "none") {
      els.gate.classList.add("hidden");
      document.body.classList.remove("auth-locked");
      return;
    }

    els.gate.classList.remove("hidden");
    document.body.classList.add("auth-locked");
    if (els.loadingCard) els.loadingCard.classList.toggle("hidden", screenName !== "loading");
    if (els.signinCard) els.signinCard.classList.toggle("hidden", screenName !== "signin");
    if (els.waitlistCard) els.waitlistCard.classList.toggle("hidden", screenName !== "waitlist");

    if (screenName === "signin") {
      if (els.googleBtn) {
        els.googleBtn.disabled = false;
        els.googleBtn.classList.remove("is-busy");
      }
      const inApp = detectInAppBrowser();
      if (els.inAppBanner) {
        els.inAppBanner.classList.toggle("hidden", !inApp.isInApp);
      }
      if (els.inAppAppName && inApp.label) {
        els.inAppAppName.textContent = inApp.label;
      }
      if (els.betaSpotsHint) {
        els.betaSpotsHint.textContent = `Private Student Beta · Limited to ${authConfig.max_beta_users} Spots`;
      }
    }

    if (screenName === "waitlist") {
      const max = authState.max_beta_users || authConfig.max_beta_users || 50;
      if (els.waitlistTitle) {
        els.waitlistTitle.textContent = `Beta Full (${max}/${max} Spots Claimed) — You're on the Waitlist!`;
      }
      if (els.waitlistEmail && authState.user && authState.user.email) {
        els.waitlistEmail.textContent = authState.user.email;
      }
    }
  }

  function renderAccountUI() {
    const els = getEls();
    const showAccount = Boolean(authState.enabled && authState.approved && authState.user);

    if (els.accountBar) {
      els.accountBar.classList.toggle("hidden", !showAccount);
    }

    if (els.adminLinkHeader) {
      els.adminLinkHeader.classList.toggle("hidden", !(showAccount && authState.is_admin));
    }
    if (els.adminLinkDrawer) {
      els.adminLinkDrawer.classList.toggle("hidden", !(showAccount && authState.is_admin));
    }

    if (!showAccount || !authState.user) return;

    const { email, full_name: fullName, avatar_url: avatarUrl } = authState.user;
    if (els.userEmailText) {
      els.userEmailText.textContent = email || fullName || "Signed in";
      els.userEmailText.title = fullName ? `${fullName} (${email})` : email;
    }

    const initial = ((fullName || email || "U").trim()[0] || "U").toUpperCase();
    if (els.userInitials) {
      els.userInitials.textContent = initial;
    }

    if (els.userAvatar && els.userInitials) {
      if (avatarUrl) {
        els.userAvatar.src = avatarUrl;
        els.userAvatar.alt = fullName || email || "Profile";
        els.userAvatar.classList.remove("hidden");
        els.userInitials.classList.add("hidden");
        els.userAvatar.onerror = () => {
          els.userAvatar.classList.add("hidden");
          els.userInitials.classList.remove("hidden");
        };
      } else {
        els.userAvatar.classList.add("hidden");
        els.userInitials.classList.remove("hidden");
      }
    }
  }

  function notifyListeners() {
    for (const fn of authListeners) {
      try {
        fn({ ...authState });
      } catch (_err) {}
    }
  }

  function bindGateUI() {
    if (uiBound) return;
    uiBound = true;
    const els = getEls();

    if (els.googleBtn) {
      els.googleBtn.addEventListener("click", async () => {
        showAuthError("");
        const inApp = detectInAppBrowser();
        if (inApp.isInApp) {
          showAuthError(
            `Google blocks sign-in inside ${inApp.label}. Tap the ⋯ menu above and choose "Open in Safari / Chrome", or tap Copy Link.`
          );
          return;
        }
        els.googleBtn.disabled = true;
        els.googleBtn.classList.add("is-busy");
        try {
          await signInWithGoogle("/");
        } catch (err) {
          els.googleBtn.disabled = false;
          els.googleBtn.classList.remove("is-busy");
          showAuthError(err.message || "Could not start Google sign-in. Please try again.");
        }
      });
    }

    if (els.copyInAppBtn) {
      els.copyInAppBtn.addEventListener("click", async () => {
        const cleanUrl = window.location.origin + window.location.pathname;
        const ok = await copyLinkToClipboard(cleanUrl);
        const orig = els.copyInAppBtn.textContent;
        els.copyInAppBtn.textContent = ok ? "Link Copied!" : "Copy Failed";
        setTimeout(() => {
          els.copyInAppBtn.textContent = orig;
        }, 2400);
      });
    }

    if (els.waitlistSignoutBtn) {
      els.waitlistSignoutBtn.addEventListener("click", () => signOut());
    }

    if (els.signOutBtn) {
      els.signOutBtn.addEventListener("click", () => signOut());
    }
  }

  // ==================== BACKEND REGISTRATION & SESSION ====================

  async function registerSessionWithBackend(session) {
    const token = session && session.access_token;
    if (!token) {
      return { ok: false, unauthorized: true };
    }

    const res = await fetch("/api/auth/register", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });

    if (res.status === 401) {
      return { ok: false, unauthorized: true };
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Registration check failed (HTTP ${res.status})`);
    }
    return { ok: true, data };
  }

  async function syncSession(session) {
    currentSession = session || null;

    if (!authConfig.enabled) {
      authState = {
        enabled: false,
        approved: true,
        status: "approved",
        is_admin: false,
        user: null,
        beta_count: 0,
        max_beta_users: authConfig.max_beta_users,
      };
      showGateScreen("none");
      renderAccountUI();
      notifyListeners();
      return authState;
    }

    if (!currentSession || !currentSession.access_token) {
      authState = {
        enabled: true,
        approved: false,
        status: "signed_out",
        is_admin: false,
        user: null,
        beta_count: 0,
        max_beta_users: authConfig.max_beta_users,
      };
      renderAccountUI();
      showGateScreen("signin");
      notifyListeners();
      return authState;
    }

    showGateScreen("loading");
    try {
      const result = await registerSessionWithBackend(currentSession);
      if (result.unauthorized) {
        if (supabaseClient) {
          await supabaseClient.auth.signOut().catch(() => {});
        }
        currentSession = null;
        authState = {
          enabled: true,
          approved: false,
          status: "signed_out",
          is_admin: false,
          user: null,
          beta_count: 0,
          max_beta_users: authConfig.max_beta_users,
        };
        renderAccountUI();
        showAuthError("Your sign-in session expired. Please continue with Google again.");
        showGateScreen("signin");
        notifyListeners();
        return authState;
      }

      const d = result.data;
      const isApproved = d.status === "approved";
      authState = {
        enabled: true,
        approved: isApproved,
        status: d.status || "waitlisted",
        is_admin: Boolean(d.is_admin),
        user: d.user || null,
        beta_count: Number(d.beta_count) || 0,
        max_beta_users: Number(d.max_beta_users) || authConfig.max_beta_users,
      };

      renderAccountUI();
      showGateScreen(isApproved ? "none" : "waitlist");
      notifyListeners();
      return authState;
    } catch (err) {
      authState = {
        enabled: true,
        approved: false,
        status: "error",
        is_admin: false,
        user: null,
        beta_count: 0,
        max_beta_users: authConfig.max_beta_users,
      };
      renderAccountUI();
      showAuthError(err.message || "Could not verify beta access. Please try again.");
      showGateScreen("signin");
      notifyListeners();
      return authState;
    }
  }

  // ==================== PUBLIC API ====================

  async function init() {
    bindGateUI();
    await fetchConfig();

    if (!authConfig.enabled) {
      return syncSession(null);
    }

    showGateScreen("loading");

    const oauthErr = readOAuthErrorFromUrl();
    try {
      supabaseClient = await createClientFromConfig(authConfig);
      const { data, error } = await supabaseClient.auth.getSession();
      cleanOAuthParamsFromUrl();

      if (error) {
        showAuthError(error.message || "Sign-in failed. Please try again.");
      } else if (oauthErr) {
        showAuthError(oauthErr);
      }

      const session = data && data.session ? data.session : null;
      await syncSession(session);

      supabaseClient.auth.onAuthStateChange((event, nextSession) => {
        currentSession = nextSession || null;
        if (event === "SIGNED_OUT") {
          syncSession(null);
        } else if (event === "SIGNED_IN" && (!authState.approved || !authState.user)) {
          syncSession(nextSession);
        }
      });

      return authState;
    } catch (err) {
      showAuthError(err.message || "Could not initialize Google sign-in.");
      showGateScreen("signin");
      return authState;
    }
  }

  async function signInWithGoogle(redirectPath) {
    if (!supabaseClient) {
      await fetchConfig();
      if (!authConfig.enabled) return;
      supabaseClient = await createClientFromConfig(authConfig);
    }
    const target = window.location.origin + (redirectPath || "/");
    const { error } = await supabaseClient.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: target,
        queryParams: {
          prompt: "select_account",
        },
      },
    });
    if (error) throw error;
  }

  async function signOut() {
    if (supabaseClient) {
      await supabaseClient.auth.signOut().catch(() => {});
    }
    currentSession = null;
    if (authConfig.enabled) {
      showAuthError("");
      await syncSession(null);
    }
  }

  async function getAccessToken() {
    if (!authConfig.enabled) return null;
    // Fast-path: return in-memory JWT in 0ms when it has >60s left before expiry
    if (
      currentSession &&
      currentSession.access_token &&
      currentSession.expires_at &&
      currentSession.expires_at * 1000 - Date.now() > 60000
    ) {
      return currentSession.access_token;
    }
    if (supabaseClient) {
      try {
        const { data } = await supabaseClient.auth.getSession();
        if (data && data.session && data.session.access_token) {
          currentSession = data.session;
          return data.session.access_token;
        }
      } catch (_err) {}
    }
    return currentSession && currentSession.access_token ? currentSession.access_token : null;
  }

  async function refreshAccessToken() {
    if (!authConfig.enabled || !supabaseClient) return null;
    try {
      const { data, error } = await supabaseClient.auth.refreshSession();
      if (!error && data && data.session && data.session.access_token) {
        currentSession = data.session;
        return data.session.access_token;
      }
    } catch (_err) {}
    return null;
  }

  async function getAuthHeaders() {
    if (!authConfig.enabled) return {};
    const token = await getAccessToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function handleUnauthorized(message) {
    if (!authConfig.enabled) return;
    currentSession = null;
    authState.approved = false;
    authState.status = "signed_out";
    renderAccountUI();
    showAuthError(message || "Your session expired. Please sign in with Google again.");
    showGateScreen("signin");
  }

  function onChange(fn) {
    if (typeof fn === "function") authListeners.push(fn);
  }

  global.LocalReaderAuth = {
    init,
    fetchConfig,
    createClientFromConfig,
    detectInAppBrowser,
    copyLinkToClipboard,
    cleanOAuthParamsFromUrl,
    readOAuthErrorFromUrl,
    signInWithGoogle,
    signOut,
    getAccessToken,
    refreshAccessToken,
    getAuthHeaders,
    handleUnauthorized,
    onChange,
    isEnabled: () => Boolean(authConfig.enabled),
    isApproved: () => Boolean(authState.approved),
    isAdmin: () => Boolean(authState.is_admin),
    getState: () => ({ ...authState }),
    getConfig: () => ({ ...authConfig }),
  };
})(window);
