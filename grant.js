// grant.html: asks for the manifest's host permissions when they're missing (see
// checkHostPermissions in background.js). permissions.request must run from a user click.
(function () {
  const origins = (browser.runtime.getManifest().host_permissions || []).slice();
  const button = document.getElementById("grant");
  const status = document.getElementById("status");

  function done() {
    button.hidden = true;
    status.className = "ok";
    status.textContent = "Done — open or reload app.warera.io to use WarEra Ops. You can close this tab.";
  }

  browser.permissions.contains({ origins }).then((has) => { if (has) done(); });

  button.addEventListener("click", async () => {
    try {
      if (await browser.permissions.request({ origins })) done();
      else {
        status.className = "err";
        status.textContent = "Not allowed. WarEra Ops can't work on WarEra without it — tap the button to try again.";
      }
    } catch (err) {
      status.className = "err";
      status.textContent = "Couldn't ask for access: " + (err && err.message ? err.message : err);
    }
  });
})();
