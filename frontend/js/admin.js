/**
 * LocalReader Studio — Private Admin Dashboard Controller
 * Protected strictly server-side by GET /api/admin/stats & GET /api/admin/export-csv.
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const els = {
    loading: $("admin-loading"),
    localNotice: $("admin-local-notice"),
    signin: $("admin-signin"),
    inAppBanner: $("admin-inapp-banner"),
    copyLinkBtn: $("btn-admin-copy-link"),
    signinError: $("admin-signin-error"),
    googleBtn: $("btn-admin-google"),
    forbidden: $("admin-forbidden"),
    deniedEmail: $("admin-denied-email"),
    deniedSignoutBtn: $("btn-denied-signout"),
    dashboard: $("admin-dashboard"),
    refreshBtn: $("btn-admin-refresh"),
    csvBtn: $("btn-admin-csv"),
    signoutBtn: $("btn-admin-signout"),
    // Metrics
    counterHeading: $("beta-counter-heading"),
    percentPill: $("beta-percent-pill"),
    serverHealthPill: $("server-health-pill"),
    progressBar: $("beta-progress-bar"),
    barFill: $("beta-bar-fill"),
    signedAs: $("admin-signed-as"),
    statActiveToday: $("stat-active-today"),
    statWaitlist: $("stat-waitlist"),
    statDocs: $("stat-docs"),
    statChunks: $("stat-chunks"),
    // Tables
    searchInput: $("admin-search"),
    studentsCountNote: $("students-count-note"),
    studentsTbody: $("students-tbody"),
    studentsEmpty: $("students-empty"),
    waitlistSection: $("waitlist-section"),
    waitlistCountNote: $("waitlist-count-note"),
    waitlistTbody: $("waitlist-tbody"),
    toast: $("toast"),
  };

  let supabaseClient = null;
  let currentSession = null;
  let cachedStudents = [];
  let cachedWaitlist = [];
  let toastTimer = null;

  function showToast(msg, kind = "info") {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.dataset.kind = kind;
    els.toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove("visible"), 3400);
  }

  function showSection(name) {
    els.loading.classList.toggle("hidden", name !== "loading");
    els.localNotice.classList.toggle("hidden", name !== "local");
    els.signin.classList.toggle("hidden", name !== "signin");
    els.forbidden.classList.toggle("hidden", name !== "forbidden");
    els.dashboard.classList.toggle("hidden", name !== "dashboard");

    const isAuthedDash = name === "dashboard";
    els.refreshBtn.classList.toggle("hidden", !isAuthedDash);
    els.csvBtn.classList.toggle("hidden", !isAuthedDash);
    els.signoutBtn.classList.toggle("hidden", !(isAuthedDash || name === "forbidden"));

    if (name === "signin") {
      const inApp = window.LocalReaderAuth.detectInAppBrowser();
      els.inAppBanner.classList.toggle("hidden", !inApp.isInApp);
      els.googleBtn.disabled = false;
    }
  }

  function showSigninError(msg) {
    if (!msg) {
      els.signinError.textContent = "";
      els.signinError.classList.add("hidden");
      return;
    }
    els.signinError.textContent = msg;
    els.signinError.classList.remove("hidden");
  }

  function formatDate(isoStr) {
    if (!isoStr) return "—";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return String(isoStr);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }

  function formatRelative(isoStr) {
    if (!isoStr) return "—";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return String(isoStr);
    const diffMs = Date.now() - d.getTime();
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days}d ago`;
    return formatDate(isoStr);
  }

  async function getFreshToken() {
    if (supabaseClient) {
      const { data } = await supabaseClient.auth.getSession();
      if (data && data.session && data.session.access_token) {
        currentSession = data.session;
        return data.session.access_token;
      }
    }
    return currentSession && currentSession.access_token ? currentSession.access_token : null;
  }

  function renderStudentsTable(query) {
    const q = (query || "").trim().toLowerCase();
    const rows = cachedStudents.filter((s) => {
      if (!q) return true;
      return (
        String(s.full_name || "").toLowerCase().includes(q) ||
        String(s.email || "").toLowerCase().includes(q)
      );
    });

    els.studentsTbody.textContent = "";
    els.studentsCountNote.textContent = q
      ? `Showing ${rows.length} of ${cachedStudents.length} students`
      : `${cachedStudents.length} student${cachedStudents.length === 1 ? "" : "s"}`;

    if (!rows.length) {
      els.studentsEmpty.classList.remove("hidden");
      return;
    }
    els.studentsEmpty.classList.add("hidden");

    const frag = document.createDocumentFragment();
    for (const s of rows) {
      const tr = document.createElement("tr");

      // Student Name + Avatar
      const tdName = document.createElement("td");
      const wrap = document.createElement("div");
      wrap.className = "student-cell";

      const displayName = (s.full_name || "").trim() || (s.email || "Student").split("@")[0];
      const initial = (displayName[0] || "S").toUpperCase();

      if (s.avatar_url) {
        const img = document.createElement("img");
        img.className = "student-avatar";
        img.src = s.avatar_url;
        img.alt = displayName;
        img.referrerPolicy = "no-referrer";
        img.onerror = () => {
          const mono = document.createElement("span");
          mono.className = "student-monogram";
          mono.textContent = initial;
          img.replaceWith(mono);
        };
        wrap.appendChild(img);
      } else {
        const mono = document.createElement("span");
        mono.className = "student-monogram";
        mono.textContent = initial;
        wrap.appendChild(mono);
      }

      const nameSpan = document.createElement("span");
      nameSpan.className = "student-name";
      nameSpan.textContent = displayName;
      wrap.appendChild(nameSpan);
      tdName.appendChild(wrap);
      tr.appendChild(tdName);

      // Email
      const tdEmail = document.createElement("td");
      tdEmail.className = "email-cell";
      tdEmail.textContent = s.email || "";
      tr.appendChild(tdEmail);

      // Joined Date
      const tdJoined = document.createElement("td");
      tdJoined.className = "date-cell";
      tdJoined.textContent = formatDate(s.created_at);
      tr.appendChild(tdJoined);

      // Last Active
      const tdActive = document.createElement("td");
      tdActive.className = "date-cell";
      tdActive.textContent = formatRelative(s.last_active_at);
      tdActive.title = formatDate(s.last_active_at);
      tr.appendChild(tdActive);

      // Docs Uploaded
      const tdDocs = document.createElement("td");
      tdDocs.className = "num-col";
      const docBadge = document.createElement("span");
      docBadge.className = "count-badge";
      docBadge.textContent = Number(s.docs_uploaded || 0).toLocaleString();
      tdDocs.appendChild(docBadge);
      tr.appendChild(tdDocs);

      // Chunks Played
      const tdChunks = document.createElement("td");
      tdChunks.className = "num-col";
      const chunkBadge = document.createElement("span");
      chunkBadge.className = "count-badge";
      chunkBadge.textContent = Number(s.chunks_played || 0).toLocaleString();
      tdChunks.appendChild(chunkBadge);
      tr.appendChild(tdChunks);

      frag.appendChild(tr);
    }

    els.studentsTbody.appendChild(frag);
  }

  function renderWaitlistTable() {
    if (!cachedWaitlist.length) {
      els.waitlistSection.classList.add("hidden");
      return;
    }
    els.waitlistSection.classList.remove("hidden");
    els.waitlistCountNote.textContent = `${cachedWaitlist.length} waiting`;
    els.waitlistTbody.textContent = "";

    const frag = document.createDocumentFragment();
    for (const w of cachedWaitlist) {
      const tr = document.createElement("tr");

      const tdName = document.createElement("td");
      tdName.className = "student-name";
      tdName.textContent = (w.full_name || "").trim() || (w.email || "").split("@")[0];
      tr.appendChild(tdName);

      const tdEmail = document.createElement("td");
      tdEmail.className = "email-cell";
      tdEmail.textContent = w.email || "";
      tr.appendChild(tdEmail);

      const tdCreated = document.createElement("td");
      tdCreated.className = "date-cell";
      tdCreated.textContent = formatDate(w.created_at);
      tr.appendChild(tdCreated);

      frag.appendChild(tr);
    }
    els.waitlistTbody.appendChild(frag);
  }

  async function loadDashboardStats(silent = false) {
    const token = await getFreshToken();
    if (!token) {
      showSection("signin");
      return;
    }

    if (!silent) {
      els.refreshBtn.disabled = true;
    }

    try {
      let res = await fetch("/api/admin/stats", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });

      if (res.status === 401 && supabaseClient) {
        const refreshed = await supabaseClient.auth.refreshSession();
        if (refreshed.data && refreshed.data.session) {
          currentSession = refreshed.data.session;
          res = await fetch("/api/admin/stats", {
            headers: { Authorization: `Bearer ${currentSession.access_token}` },
            cache: "no-store",
          });
        }
      }

      if (res.status === 401) {
        showSigninError("Your admin session expired. Please sign in with Google again.");
        showSection("signin");
        return;
      }

      if (res.status === 403) {
        const email =
          (currentSession && currentSession.user && currentSession.user.email) || "this account";
        els.deniedEmail.textContent = email;
        showSection("forbidden");
        return;
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.detail || `Failed to load stats (HTTP ${res.status})`);
      }

      const data = await res.json();
      const totalUsers = Number(data.total_users || 0);
      const maxUsers = Math.max(1, Number(data.max_beta_users || 50));
      const pct = Math.min(100, Math.round((totalUsers / maxUsers) * 100));

      els.counterHeading.textContent = `${totalUsers} / ${maxUsers} Students Signed Up`;
      els.percentPill.textContent = `${pct}% Full`;
      els.progressBar.setAttribute("aria-valuemax", String(maxUsers));
      els.progressBar.setAttribute("aria-valuenow", String(totalUsers));
      els.barFill.style.width = `${pct}%`;
      els.barFill.classList.toggle("is-full", totalUsers >= maxUsers);

      const adminEmail =
        (currentSession && currentSession.user && currentSession.user.email) || "";
      els.signedAs.textContent = adminEmail
        ? `Signed in as Admin (${adminEmail}) · Updated ${new Date().toLocaleTimeString()}`
        : `Updated ${new Date().toLocaleTimeString()}`;

      if (data.server) {
        const parts = [];
        if (data.server.rss_mb !== null && data.server.rss_mb !== undefined) {
          parts.push(`RAM ${data.server.rss_mb} MB`);
        }
        if (data.server.cache && typeof data.server.cache.hit_rate_pct === "number") {
          parts.push(`Cache ${data.server.cache.hit_rate_pct}%`);
        }
        if (parts.length) {
          els.serverHealthPill.textContent = parts.join(" · ");
          els.serverHealthPill.classList.remove("hidden");
        }
      }

      els.statActiveToday.textContent = Number(data.active_today || 0).toLocaleString();
      els.statWaitlist.textContent = Number(data.waitlist_count || 0).toLocaleString();
      els.statDocs.textContent = Number(data.total_docs_uploaded || 0).toLocaleString();
      els.statChunks.textContent = Number(data.total_chunks_played || 0).toLocaleString();

      cachedStudents = Array.isArray(data.students) ? data.students : [];
      cachedWaitlist = Array.isArray(data.waitlist) ? data.waitlist : [];

      renderStudentsTable(els.searchInput.value);
      renderWaitlistTable();
      showSection("dashboard");
      if (!silent) {
        showToast("Dashboard updated", "success");
      }
    } catch (err) {
      showToast(err.message || "Could not load admin dashboard", "error");
      if (els.dashboard.classList.contains("hidden")) {
        showSigninError(err.message || "Could not load admin dashboard.");
        showSection("signin");
      }
    } finally {
      els.refreshBtn.disabled = false;
    }
  }

  async function exportCsv() {
    const token = await getFreshToken();
    if (!token) {
      showSection("signin");
      return;
    }

    els.csvBtn.disabled = true;
    try {
      const res = await fetch("/api/admin/export-csv", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `CSV export failed (HTTP ${res.status})`);
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const stamp = new Date().toISOString().slice(0, 10);
      a.download = `localreader_beta_users_${stamp}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      showToast("Exported student beta CSV", "success");
    } catch (err) {
      showToast(err.message || "CSV export failed", "error");
    } finally {
      els.csvBtn.disabled = false;
    }
  }

  async function doSignOut() {
    if (supabaseClient) {
      await supabaseClient.auth.signOut().catch(() => {});
    }
    currentSession = null;
    showSigninError("");
    showSection("signin");
  }

  function bindEvents() {
    els.googleBtn.addEventListener("click", async () => {
      showSigninError("");
      const inApp = window.LocalReaderAuth.detectInAppBrowser();
      if (inApp.isInApp) {
        showSigninError(
          `Google blocks sign-in inside ${inApp.label}. Open this link in Safari or Chrome first.`
        );
        return;
      }
      els.googleBtn.disabled = true;
      try {
        const { error } = await supabaseClient.auth.signInWithOAuth({
          provider: "google",
          options: {
            redirectTo: window.location.origin + "/admin",
            queryParams: { prompt: "select_account" },
          },
        });
        if (error) throw error;
      } catch (err) {
        els.googleBtn.disabled = false;
        showSigninError(err.message || "Google sign-in failed.");
      }
    });

    els.copyLinkBtn.addEventListener("click", async () => {
      const ok = await window.LocalReaderAuth.copyLinkToClipboard(window.location.origin + "/admin");
      const orig = els.copyLinkBtn.textContent;
      els.copyLinkBtn.textContent = ok ? "Link Copied!" : "Copy Failed";
      setTimeout(() => {
        els.copyLinkBtn.textContent = orig;
      }, 2200);
    });

    els.refreshBtn.addEventListener("click", () => loadDashboardStats(false));
    els.csvBtn.addEventListener("click", exportCsv);
    els.signoutBtn.addEventListener("click", doSignOut);
    els.deniedSignoutBtn.addEventListener("click", doSignOut);
    els.searchInput.addEventListener("input", () => renderStudentsTable(els.searchInput.value));
  }

  async function init() {
    bindEvents();
    showSection("loading");

    const cfg = await window.LocalReaderAuth.fetchConfig();
    if (!cfg.enabled) {
      showSection("local");
      return;
    }

    const oauthErr = window.LocalReaderAuth.readOAuthErrorFromUrl();
    try {
      supabaseClient = await window.LocalReaderAuth.createClientFromConfig(cfg);
      const { data, error } = await supabaseClient.auth.getSession();
      window.LocalReaderAuth.cleanOAuthParamsFromUrl();

      if (error) {
        showSigninError(error.message || "Authentication failed.");
      } else if (oauthErr) {
        showSigninError(oauthErr);
      }

      currentSession = data && data.session ? data.session : null;
      if (!currentSession) {
        showSection("signin");
        return;
      }

      await loadDashboardStats(true);
    } catch (err) {
      showSigninError(err.message || "Could not initialize admin sign-in.");
      showSection("signin");
    }
  }

  init();
})();
