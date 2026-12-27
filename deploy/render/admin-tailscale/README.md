# Admin server on Render, over Tailscale

The admin API runs as its own Render **background worker**. A worker has no public URL, and the server listens on loopback only, so nothing on the internet or on Render's private network can reach it. [`run.sh`](run.sh) joins your tailnet and publishes the server there with `tailscale serve`, at `https://<TS_HOSTNAME>.<tailnet>.ts.net`. Admins reach it from a device on the tailnet, and the app's pages call it from their browser.

The image ([`Dockerfile`](Dockerfile)) builds the backend from the same commit as the public API and adds Tailscale's pinned static build. It follows Render's [userspace-networking example](https://github.com/render-examples/tailscale), so it needs no root and no TUN device. `run.sh` stays in the foreground and supervises `tailscaled` and the admin server. If either one exits, it stops the other and exits non-zero, and Render restarts the worker. On every stop it logs the node out, so the ephemeral node and its name are freed at once.

The worker has a 1 GB disk, for two reasons:

- **The deploy order.** Without a disk, Render starts the new instance before it stops the old one. The old node still holds the name when the new one joins, so the new one comes up as `thunderbolt-admin-1` and `ADMIN_API_URL` points at nothing. With a disk, Render stops the old instance first. The admin screens are down for about a minute on each deploy.
- **The HTTPS certificate.** The worker deploys on every commit, and Let's Encrypt issues at most five certificates a week for one name. `run.sh` keeps Tailscale's state directory, which holds the certificate, on the disk. A new instance reuses the certificate and only asks for a new one when it is close to expiring.

## 1. Tailscale

1. **Tag.** In the tailnet policy file, create `tag:thunderbolt-admin` and say who owns it:

   ```jsonc
   "tagOwners": { "tag:thunderbolt-admin": ["autogroup:admin"] },
   ```

2. **Access.** Remove the default allow-all rule that new tailnets ship with, and let only your Thunderbolt admins reach the node, on port 443 alone:

   ```jsonc
   "grants": [
     { "src": ["group:thunderbolt-admins"], "dst": ["tag:thunderbolt-admin"], "ip": ["tcp:443"] },
   ],
   ```

   Port 443 alone matters. In userspace networking, Tailscale forwards a tailnet connection to any port on the node to the same port on its loopback. While a policy admits `tcp:8001`, a peer reaches the admin server directly over plain HTTP, around `tailscale serve`, and can set its own `X-Forwarded-For`. With only 443 allowed, every connection goes through `serve`. The tag owns the node, so no one's personal-device rules apply to it.

3. **HTTPS.** Turn on MagicDNS and HTTPS certificates under **DNS** in the admin console. `tailscale serve --https` needs both.

4. **Auth key.** Under **Settings → Keys**, generate an auth key that is **reusable**, **ephemeral**, **pre-approved** and tagged `tag:thunderbolt-admin`. Ephemeral matters: the worker keeps its state in memory, so each deploy joins as a new node. Give the key the shortest expiry you're willing to rotate. `run.sh` hands the key to `tailscale up` through a temporary file, deletes the file once the node has joined, and passes the key to no other process.

## 2. Render

1. **Env group.** Put the public API's settings in an env group named `thunderbolt-api`, and attach it to the public API. Include everything the two servers share: `DATABASE_URL` (the internal connection string), `BETTER_AUTH_SECRET`, `SECRETS_ENCRYPTION_KEY`, `BETTER_AUTH_URL`, `APP_URL`, `CORS_ORIGINS`, `TRUSTED_ORIGINS`, `AUTH_MODE` and the identity-provider settings, `MIN_APP_VERSION`, and email. The admin server reads the same settings as the API, and a shared group keeps them from drifting. `BETTER_AUTH_SECRET` matters most: the public API signs the short-lived admin pass with a key derived from it, and this server verifies it. Leave the API's own `TRUSTED_PROXY` on the API service, not in the group.

2. **Worker.** Create the worker from [`render.yaml`](render.yaml), on its own or merged into the Blueprint that holds the public API. Render asks once for `TS_AUTHKEY`, the key from step 4. The script refuses to start without it. If you create the worker by hand instead, add the disk from `render.yaml` (mount path `/var/data`).

   The worker sets `TRUSTED_PROXY=1`, overriding anything in the group. `tailscale serve` is the one proxy in front of the server and sets `X-Forwarded-For` to the tailnet client's address, so the server logs the admin's own tailnet address. That's safe only with the port-443-only policy from step 2.

3. **Public API.** Set `ADMIN_API_URL` on the public API, with your tailnet's name (shown under **DNS** in the admin console). Change the hostname too if you changed `TS_HOSTNAME`:

   ```sh
   ADMIN_API_URL=https://thunderbolt-admin.<tailnet>.ts.net/v1
   ```

   The API serves it to the app in `/v1/config`. Until it's set, the admin screens say the admin server isn't configured.

## Check after deploying

- **`tailscale serve` from a worker.** The worker's log should show the node joining and `serve` starting. From a tailnet device, `curl https://thunderbolt-admin.<tailnet>.ts.net/v1/health` should answer, and nothing from a device off the tailnet should. `curl http://thunderbolt-admin.<tailnet>.ts.net:8001/v1/health` must not answer either, unless your policy admits every port (see step 2).
- **The node name and certificate after a redeploy.** Deploy a second time. The new node must come back as `thunderbolt-admin`, not `thunderbolt-admin-1`. If the name moves, check that the disk is attached. The log should not show a new `got cert` line: the certificate comes from the disk.
- **The browser's local-network prompt.** Tailnet addresses are in 100.64.0.0/10. The first time an admin opens the admin screens, the browser asks to let the app reach devices on the local network, and they must allow it. [Admin server](../../../docs/self-hosting/configuration.md#admin-server) covers the prompt and the managed-browser policy.

## Rotating the key

Generate a new key as in step 4, replace `TS_AUTHKEY` on the worker, and redeploy. Revoke the old key in the admin console.
