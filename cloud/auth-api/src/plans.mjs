export function pricingPage(key) {
  if (!/^pk_(live|test)_[A-Za-z0-9_-]+$/.test(key)) throw new Error("Missing Clerk publishable key.");
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>EMS Account Plans — ems.church</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7fb;
      --surface: #ffffff;
      --border: #dfe4ee;
      --text: #161d2b;
      --muted: #526078;
      --accent: #1c71d8;
      --gold: #e5a50a;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f141e;
        --surface: #171e2c;
        --border: rgba(255, 255, 255, 0.1);
        --text: #f3f6fc;
        --muted: #9aa7bd;
        --accent: #62a0ea;
        --gold: #f6c453;
      }
    }
    * { box-sizing: border-box; }
    body {
      font: 1rem/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      margin: 0;
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
    }
    .page {
      margin: auto;
      max-width: 68rem;
      padding: 1.75rem 1.5rem 3.5rem;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      padding-bottom: 1.25rem;
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 0.75rem;
      text-decoration: none;
      color: inherit;
    }
    .brand-title {
      display: flex;
      flex-direction: column;
      line-height: 1.15;
    }
    .brand-title strong {
      font-size: 1.05rem;
      letter-spacing: -0.02em;
    }
    .brand-title span {
      font-size: 0.78rem;
      color: var(--muted);
      font-weight: 600;
    }
    .intro {
      margin-top: 2rem;
      max-width: 44rem;
    }
    h1 {
      font-size: clamp(1.6rem, 3vw, 2.1rem);
      letter-spacing: -0.03em;
      margin: 0 0 0.5rem;
    }
    .intro p {
      margin: 0;
      color: var(--muted);
    }
    .back-link {
      display: inline-block;
      margin-top: 0.75rem;
      color: var(--accent);
      text-decoration: none;
      font-weight: 600;
      font-size: 0.92rem;
    }
    .back-link:hover { text-decoration: underline; }
    #plans {
      margin-top: 2rem;
      padding: 1.5rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      min-height: 120px;
    }
  </style>
  <script defer crossorigin="anonymous" src="https://clerk.ems.church/npm/@clerk/ui@1/dist/ui.browser.js"></script>
  <script defer crossorigin="anonymous" data-clerk-publishable-key="${key}"
    src="https://clerk.ems.church/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>
</head>
<body>
  <div class="page">
    <header>
      <a class="brand" href="https://ems.church">
        <svg viewBox="0 0 40 40" width="36" height="36" fill="none" aria-hidden="true">
          <rect x="12" y="32" width="16" height="3.2" rx="1.6" fill="#24334d"/>
          <rect x="3" y="5" width="34" height="25" rx="5.5" fill="#182235" stroke="#62a0ea" stroke-opacity="0.4" stroke-width="1.2"/>
          <rect x="6" y="8" width="28" height="19" rx="3.5" fill="#1c71d8"/>
          <rect x="13.5" y="12" width="2.5" height="11" rx="1.25" fill="#f6c453"/>
          <path d="M18.2 12.6C18.2 11.8 19.1 11.3 19.8 11.8L27.2 16.7C27.8 17.1 27.8 18.0 27.2 18.4L19.8 23.3C19.1 23.8 18.2 23.3 18.2 22.5V12.6Z" fill="#ffffff"/>
        </svg>
        <span class="brand-title">
          <strong>EMS Media System</strong>
          <span>ems.church · Account &amp; Plans</span>
        </span>
      </a>
      <div id="user"></div>
    </header>
    <main>
      <div class="intro">
        <h1>EMS account plans</h1>
        <p>Choose a plan with Web Bibles. After checkout, return to Preferences in EMS and select Refresh access. Bundled offline Bibles remain free without an account.</p>
        <a class="back-link" href="https://ems.church">← Back to ems.church</a>
      </div>
      <div id="plans" role="status">Loading plans…</div>
    </main>
  </div>
  <script>
    window.addEventListener("load", async () => {
      const plans = document.getElementById("plans");
      try {
        await Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
        if (!Clerk.user) return Clerk.redirectToSignIn({ redirectUrl: location.origin + location.pathname });
        Clerk.mountUserButton(document.getElementById("user"));
        plans.textContent = "";
        Clerk.mountPricingTable(plans);
      } catch {
        plans.textContent = "Plans are unavailable. Please reload this page to try again.";
      }
    });
  </script>
</body>
</html>`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  } });
}
