# Automatic Codex sign-in

When OpenAI sends the browser to `http://localhost:1455/auth/callback`, Switchyard should save the account and refresh the dashboard without asking the user to paste that URL. This works from a browser on the Switchyard host. The fixed OpenAI callback cannot reach Switchyard from a different device; the same sign-in must still support paste-back. OpenAI sign-in and consent are unchanged. Device-code authentication is not part of this change.

Use a dedicated HTTP listener for the fixed path, not a second copy of the dashboard. Native installs bind it to `127.0.0.1`; production Compose binds it inside the container and publishes it on host loopback only. Production Compose requires a free host port 1455. A native bind failure leaves the dashboard running with paste-back available. The listener verifies method, host, path, and a live single-use Codex OAuth state. Exchange tokens with the original PKCE verifier, then reuse sealed account persistence. Never put codes or tokens in callback status or HTML. No new dependencies or database changes.

The dashboard polls the existing OAuth poll endpoint only for flows that advertise automatic completion. It shows success and reloads accounts only after persistence. A collapsed paste-back form stays available on the same attempt, including for remote browsers. Other providers retain their existing flows.
