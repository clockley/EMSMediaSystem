export function pricingPage(key) {
  if (!/^pk_(live|test)_[A-Za-z0-9_-]+$/.test(key)) throw new Error("Missing Clerk publishable key.");
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>EMS account plans</title>
  <style>
    body { font: 1rem/1.5 system-ui,sans-serif; margin: auto; max-width: 66rem; padding: 2rem; color: #1d2843 }
    header { display: flex; align-items: center; justify-content: space-between }
    h1 { font-size: 1.6rem }
    #plans { margin-top: 2rem }
  </style>
  <script defer crossorigin="anonymous" src="https://clerk.ems.church/npm/@clerk/ui@1/dist/ui.browser.js"></script>
  <script defer crossorigin="anonymous" data-clerk-publishable-key="${key}"
    src="https://clerk.ems.church/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>
</head>
<body>
  <header><h1>EMS account plans</h1><div id="user"></div></header>
  <p>Choose a plan with Web Bibles. After checkout, return to Preferences in EMS and select Refresh access.</p>
  <div id="plans" role="status">Loading plans…</div>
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
