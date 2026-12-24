export function pricingPage(key) {
  if (!/^pk_(live|test)_[A-Za-z0-9_-]+$/.test(key)) throw new Error("Missing Clerk publishable key.");
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#1c71d8">
  <title>EMS Account Plans — ems.church</title>
  <link rel="icon" href="https://ems.church/favicon.svg" type="image/svg+xml">
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fc;
      --bg-alt: #eef2f9;
      --surface: #ffffff;
      --surface-muted: #f0f4fa;
      --border: rgba(22, 33, 56, 0.11);
      --border-strong: rgba(22, 33, 56, 0.2);
      --text: #111827;
      --text-secondary: #42526e;
      --text-muted: #62728d;
      --primary: #1c71d8;
      --primary-hover: #155ab0;
      --primary-soft: rgba(28, 113, 216, 0.11);
      --primary-ink: #ffffff;
      --gold: #c98a00;
      --header-bg: rgba(246, 248, 252, 0.82);
      --shadow-md: 0 12px 32px rgba(15, 25, 48, 0.09);
      --radius-sm: 8px;
      --radius-lg: 20px;
      --container: 1180px;
      --header-h: 68px;
      --font-sans: system-ui, -apple-system, "Segoe UI", Roboto, "Adwaita Sans", Cantarell, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0b1019;
        --bg-alt: #0f1623;
        --surface: #131c2b;
        --surface-muted: #1b273c;
        --border: rgba(148, 179, 224, 0.13);
        --border-strong: rgba(148, 179, 224, 0.24);
        --text: #f3f6fc;
        --text-secondary: #b7c4da;
        --text-muted: #8b9bb5;
        --primary: #4c95ec;
        --primary-hover: #62a4f1;
        --primary-soft: rgba(76, 149, 236, 0.17);
        --primary-ink: #08111f;
        --gold: #f6c453;
        --header-bg: rgba(11, 16, 25, 0.8);
        --shadow-md: 0 14px 36px rgba(0, 0, 0, 0.36);
      }
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #0b1019;
      --bg-alt: #0f1623;
      --surface: #131c2b;
      --surface-muted: #1b273c;
      --border: rgba(148, 179, 224, 0.13);
      --border-strong: rgba(148, 179, 224, 0.24);
      --text: #f3f6fc;
      --text-secondary: #b7c4da;
      --text-muted: #8b9bb5;
      --primary: #4c95ec;
      --primary-hover: #62a4f1;
      --primary-soft: rgba(76, 149, 236, 0.17);
      --primary-ink: #08111f;
      --gold: #f6c453;
      --header-bg: rgba(11, 16, 25, 0.8);
      --shadow-md: 0 14px 36px rgba(0, 0, 0, 0.36);
    }
    :root[data-theme="light"] {
      color-scheme: light;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      font-family: var(--font-sans);
      font-size: 16px;
      line-height: 1.6;
      background: var(--bg);
      color: var(--text);
      -webkit-font-smoothing: antialiased;
    }
    img, svg {
      display: block;
    }
    [hidden] {
      display: none !important;
    }
    :where(a, button):focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 2px;
      border-radius: 6px;
    }
    .container {
      width: min(100% - 2rem, var(--container));
      margin-inline: auto;
    }
    .site-header {
      position: sticky;
      top: 0;
      z-index: 100;
      height: var(--header-h);
      background: var(--header-bg);
      backdrop-filter: saturate(180%) blur(16px);
      -webkit-backdrop-filter: saturate(180%) blur(16px);
      border-bottom: 1px solid var(--border);
    }
    .header-inner {
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 0.65rem;
      text-decoration: none;
      color: inherit;
      flex-shrink: 0;
    }
    .brand-icon {
      width: 34px;
      height: 34px;
    }
    .brand-text {
      display: flex;
      flex-direction: column;
      line-height: 1.1;
    }
    .brand-name {
      font-size: 0.98rem;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .brand-domain {
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--text-muted);
    }
    .site-nav {
      display: flex;
      align-items: center;
      gap: 0.25rem;
    }
    .site-nav a {
      padding: 0.45rem 0.75rem;
      border-radius: var(--radius-sm);
      font-size: 0.9rem;
      font-weight: 500;
      color: var(--text-secondary);
      text-decoration: none;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .site-nav a:hover {
      color: var(--text);
      background: var(--primary-soft);
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 0.6rem;
    }
    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 38px;
      height: 38px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-secondary);
      cursor: pointer;
      transition: border-color 140ms ease, color 140ms ease, background-color 140ms ease;
    }
    .icon-btn:hover {
      color: var(--text);
      border-color: var(--border-strong);
      background: var(--surface-muted);
    }
    #user {
      display: inline-flex;
      align-items: center;
      min-height: 32px;
    }
    .plans-main {
      position: relative;
      overflow: clip;
      flex: 1 0 auto;
      padding: 3.25rem 0 4rem;
    }
    .plans-main::before {
      content: "";
      position: absolute;
      inset: -140px 0 auto 0;
      height: 520px;
      background:
        radial-gradient(ellipse 68% 58% at 50% 25%, rgba(53, 132, 228, 0.16), transparent 68%),
        radial-gradient(ellipse 40% 35% at 72% 18%, rgba(246, 196, 83, 0.11), transparent 72%);
      pointer-events: none;
      z-index: 0;
    }
    .plans-main .container {
      position: relative;
      z-index: 1;
    }
    .intro {
      max-width: 46rem;
    }
    .eyebrow-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.35rem 0.85rem;
      border-radius: 999px;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--primary);
      background: var(--primary-soft);
      border: 1px solid rgba(53, 132, 228, 0.22);
    }
    .eyebrow-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--gold);
    }
    h1 {
      margin: 1rem 0 0.65rem;
      font-size: clamp(1.9rem, 3.6vw, 2.6rem);
      font-weight: 800;
      line-height: 1.12;
      letter-spacing: -0.032em;
    }
    .intro p {
      margin: 0;
      color: var(--text-secondary);
      font-size: 1.02rem;
    }
    .back-link {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      margin-top: 1rem;
      color: var(--primary);
      text-decoration: none;
      font-weight: 600;
      font-size: 0.92rem;
    }
    .back-link:hover {
      color: var(--primary-hover);
      text-decoration: underline;
    }
    #plans {
      margin-top: 2rem;
      padding: 1.5rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-md);
      min-height: 140px;
      color: var(--text-secondary);
    }
    .site-footer {
      border-top: 1px solid var(--border);
      background: var(--surface);
      padding: 2rem 0 2.25rem;
    }
    .footer-bottom {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      font-size: 0.85rem;
      color: var(--text-muted);
    }
    .footer-legal {
      margin: 1rem 0 0;
      font-size: 0.78rem;
      line-height: 1.55;
      color: var(--text-muted);
    }
    @media (max-width: 760px) {
      .site-nav {
        display: none;
      }
      .plans-main {
        padding: 2.25rem 0 3rem;
      }
      #plans {
        padding: 1rem;
      }
    }
  </style>
  <script defer crossorigin="anonymous" src="https://clerk.ems.church/npm/@clerk/ui@1/dist/ui.browser.js"></script>
  <script defer crossorigin="anonymous" data-clerk-publishable-key="${key}"
    src="https://clerk.ems.church/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>
</head>
<body>
  <header class="site-header">
    <div class="container header-inner">
      <a class="brand" href="https://ems.church" aria-label="EMS Media System home">
        <svg class="brand-icon" viewBox="0 0 40 40" width="34" height="34" fill="none" aria-hidden="true">
          <rect x="12" y="32" width="16" height="3.2" rx="1.6" fill="#24334d"/>
          <rect x="3" y="5" width="34" height="25" rx="5.5" fill="#182235" stroke="#62a0ea" stroke-opacity="0.4" stroke-width="1.2"/>
          <rect x="6" y="8" width="28" height="19" rx="3.5" fill="#1c71d8"/>
          <rect x="13.5" y="12" width="2.5" height="11" rx="1.25" fill="#f6c453"/>
          <path d="M18.2 12.6C18.2 11.8 19.1 11.3 19.8 11.8L27.2 16.7C27.8 17.1 27.8 18.0 27.2 18.4L19.8 23.3C19.1 23.8 18.2 23.3 18.2 22.5V12.6Z" fill="#ffffff"/>
        </svg>
        <span class="brand-text">
          <span class="brand-name">EMS Media System</span>
          <span class="brand-domain">ems.church</span>
        </span>
      </a>

      <nav class="site-nav" aria-label="Primary navigation">
        <a href="https://ems.church">Home</a>
        <a href="https://ems.church/#features">Features</a>
        <a href="https://remote.ems.church">Mobile Remote</a>
      </nav>

      <div class="header-actions">
        <button id="themeToggle" class="icon-btn" type="button" aria-label="Toggle color theme" title="Toggle color theme">
          <svg id="themeIconSun" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden>
            <circle cx="12" cy="12" r="4"></circle>
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>
          </svg>
          <svg id="themeIconMoon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>
          </svg>
        </button>
        <div id="user"></div>
      </div>
    </div>
  </header>

  <main class="plans-main">
    <div class="container">
      <div class="intro">
        <span class="eyebrow-pill">
          <span class="eyebrow-dot" aria-hidden="true"></span>
          Optional Add-On · Web Bibles
        </span>
        <h1>EMS account plans</h1>
        <p>Choose a plan with Web Bibles. After checkout, return to Preferences in EMS and select Refresh access. Bundled offline Bibles remain free without an account.</p>
        <a class="back-link" href="https://ems.church">← Back to ems.church</a>
      </div>
      <div id="plans" role="status">Loading plans…</div>
    </div>
  </main>

  <footer class="site-footer">
    <div class="container">
      <div class="footer-bottom">
        <span>© 2019–2026 Christian Lockley · EMS Media System</span>
        <span>Free software under the GNU General Public License v3 or later</span>
      </div>
      <p class="footer-legal">
        EMS Media System is an independent open-source project and is not affiliated with, endorsed by, or sponsored by EasyWorship (Softouch Development, Inc.), Microsoft, CCLI, or API.Bible. All product names and trademarks are the property of their respective owners.
      </p>
    </div>
  </footer>

  <script>
    (() => {
      const THEME_KEY = "ems-site-theme";
      const FONT_SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, "Adwaita Sans", Cantarell, sans-serif';
      const root = document.documentElement;
      const themeBtn = document.getElementById("themeToggle");
      const sunIcon = document.getElementById("themeIconSun");
      const moonIcon = document.getElementById("themeIconMoon");
      const plansEl = document.getElementById("plans");
      const userEl = document.getElementById("user");
      let mounted = false;

      function resolvedTheme() {
        const saved = root.getAttribute("data-theme");
        if (saved === "light" || saved === "dark") return saved;
        return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      }

      function clerkAppearance(isDark) {
        return {
          variables: isDark ? {
            colorPrimary: "#4c95ec",
            colorPrimaryForeground: "#08111f",
            colorBackground: "#131c2b",
            colorForeground: "#f3f6fc",
            colorText: "#f3f6fc",
            colorMutedForeground: "#8b9bb5",
            colorTextSecondary: "#b7c4da",
            colorMuted: "#1b273c",
            colorNeutral: "#b7c4da",
            colorBorder: "rgba(148, 179, 224, 0.13)",
            colorInput: "#1b273c",
            colorInputBackground: "#1b273c",
            colorInputForeground: "#f3f6fc",
            colorInputText: "#f3f6fc",
            borderRadius: "10px",
            fontFamily: FONT_SANS,
          } : {
            colorPrimary: "#1c71d8",
            colorPrimaryForeground: "#ffffff",
            colorBackground: "#ffffff",
            colorForeground: "#111827",
            colorText: "#111827",
            colorMutedForeground: "#62728d",
            colorTextSecondary: "#42526e",
            colorMuted: "#f0f4fa",
            colorNeutral: "#42526e",
            colorBorder: "rgba(22, 33, 56, 0.11)",
            colorInput: "#f0f4fa",
            colorInputBackground: "#f0f4fa",
            colorInputForeground: "#111827",
            colorInputText: "#111827",
            borderRadius: "10px",
            fontFamily: FONT_SANS,
          },
        };
      }

      function mountClerkWidgets() {
        const appearance = clerkAppearance(resolvedTheme() === "dark");
        if (mounted) {
          if (typeof Clerk.unmountUserButton === "function") Clerk.unmountUserButton(userEl);
          if (typeof Clerk.unmountPricingTable === "function") Clerk.unmountPricingTable(plansEl);
        }
        plansEl.textContent = "";
        Clerk.mountUserButton(userEl, { appearance });
        Clerk.mountPricingTable(plansEl, { appearance });
        mounted = true;
      }

      function syncThemeButton() {
        const isDark = resolvedTheme() === "dark";
        sunIcon?.toggleAttribute("hidden", !isDark);
        moonIcon?.toggleAttribute("hidden", isDark);
        if (themeBtn) {
          themeBtn.setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
          themeBtn.setAttribute("title", isDark ? "Switch to light mode" : "Switch to dark mode");
        }
      }

      try {
        const stored = localStorage.getItem(THEME_KEY);
        if (stored === "light" || stored === "dark") {
          root.setAttribute("data-theme", stored);
        }
      } catch {
        // Ignore storage errors in restricted contexts.
      }

      syncThemeButton();

      themeBtn?.addEventListener("click", () => {
        const next = resolvedTheme() === "dark" ? "light" : "dark";
        root.setAttribute("data-theme", next);
        try {
          localStorage.setItem(THEME_KEY, next);
        } catch {
          // Ignore storage errors.
        }
        syncThemeButton();
        if (mounted) mountClerkWidgets();
      });

      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        if (!root.getAttribute("data-theme")) {
          syncThemeButton();
          if (mounted) mountClerkWidgets();
        }
      });

      window.addEventListener("load", async () => {
        try {
          const appearance = clerkAppearance(resolvedTheme() === "dark");
          await Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor }, appearance });
          if (!Clerk.user) return Clerk.redirectToSignIn({ redirectUrl: location.origin + location.pathname });
          mountClerkWidgets();
        } catch {
          plansEl.textContent = "Plans are unavailable. Please reload this page to try again.";
        }
      });
    })();
  </script>
</body>
</html>`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  } });
}
