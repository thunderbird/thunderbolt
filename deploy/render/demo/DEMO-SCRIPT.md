# ACME live demo

> **No Thunderbolt sign-in as an ACME user before the live SCIM push, even for a smoke test.** An early sign-in creates a conflicting account and sends the match to link review. Use only `ops@tbdemo.example` in Thunderbolt until all five ACME members appear.

## Warm up before the demo

That morning, switch `haystack-full-admin` and `haystack-full-agent` to `0.5c-512mb`. Wait for both deployments to go green. A failed deployment leaves the previous size in place.

**30 minutes before the demo**

- [ ] Check those two sizes. Resume `haystack-full-idp` and `haystack-full-api` if suspended. Open `https://<idp host>/realms/acme` and wait for the realm details.
- [ ] Wait for HTTP 200 from `https://<admin host>/v1/health`, `https://<agent host>/health` and `https://<api host>/v1/health`. If one fails, check its deployment and retry. Start the [keep-warm loop](README.md#demo-day) in case a service is still on `free` during the event.
- [ ] **A · Operator.**
  - Open `https://<app host>`. If prompted, enter `ops@tbdemo.example` in the email field, click **Continue**, then **SSO**.
  - Open **Admin** → **Members**. Only the operator should appear. If rehearsal data remains, [restore the baseline](README.md#rehearse-and-reset) and sign back in.
  - Under **Security**, open **Usage** → **Limits**. Expect **No limits yet**.
  - Under **Security**, open **Sign In** → **ACME** → **Provisioning**. Leave **Turn on SCIM** untouched. Return to **Members**.
- [ ] **C · Maya** and **D · Tom.** Use two separate browser profiles. Clear site data for `<app host>` in each. Open the app and stop at **Sign in** in both. Signing out of Thunderbolt does not end the Keycloak session, so a reused profile can still be signed in as the wrong person. If either profile has the wrong Keycloak session, use a fresh profile.
- [ ] Unlock the password manager. Prepare a private terminal at the repository root with `KEYCLOAK_URL`, `KC_ADMIN_USER` and `KC_ADMIN_PASSWORD` exported. Keep the SCIM fallback command from the push step ready. Turn off notifications, hide bookmarks and set the zoom for the room.

**5 minutes before the demo**

- [ ] **B · Keycloak.** Sign in to the console as the permanent admin. Choose realm `acme` and open **Users**. Open this window last to keep the session fresh.

## Present in about 15 minutes

### Show ACME's directory · 1 min

**B.** Show **Users**. Maya Chen, Diego Alvarez, Aisha Okafor, Priya Raman and Tom Becker already work at ACME. Open **Groups** and point out Engineering, Legal and Sales. Contrast those five people with the single operator in A.

**If the list is empty**, check the realm is `acme` and reload **Users**.

**If Jordan Lee is already listed**, a rehearsal was not reset. Delete him in B or skip his creation later and expect seven members instead of six. Show his Engineering membership either way.

### Turn on provisioning · 2 min

**A.** Under **Security**, click **Sign In** → **ACME** → **Provisioning**. Show **Sign-in becomes SSO-only**. Each person needs a SCIM record before signing in. Hide the projection, then click **Turn on SCIM**. The card shows the **SCIM base URL** and the one-time **SCIM token** in plain text. Keep the card open and the projection hidden.

**If the card closes**, click **Issue a new credential** and use the new token. The previous credential stays valid until revoked.

### Push the directory from Keycloak · 2 min

**B.** In `acme`, open **User Federation** and choose the **keycloak-scim-outbound** provider card. Name the target `thunderbolt`. In A, click the copy button beside **SCIM base URL** and paste the URL into B. Repeat with **SCIM token**. Click **Done** in A. Make sure the token is hidden in B before turning the projection back on.

Set the options below. They control how the target matches people and handles departures.

| Setting                       | Value        |
| ----------------------------- | ------------ |
| Lookup Mode                   | `externalId` |
| Adopt Legacy Accounts         | Off          |
| Discover Attribute Mutability | On           |
| Update Work Email             | On           |
| Sync Groups                   | On           |
| Deprovision Action            | `deactivate` |

Click **Save**. Keycloak returns to **User Federation**. Open `thunderbolt`, then choose **Synchronize all users** from its action menu at the top right. Show the sync result.

**If the form or sync fails**, privately export the copied URL as `SCIM_BASE_URL` and the token as `SCIM_TOKEN`. Run `bun deploy/render/demo/scim-target.ts`. It creates or updates the target and runs a full sync. Check for zero failures. Keep C and D signed out until the records arrive.

### Count the people and groups · 1 min

**A.** Reload **Members**. Show six people, the operator plus five from ACME. Open **Groups** and select Engineering, Legal and Sales in turn. Each says **Managed by ACME**, so the memberships are read-only here. Aisha belongs to both Engineering and Sales.

**If anyone is missing**, run **Synchronize all users** again in B and reload A. Use the terminal fallback if needed. If the push still fails, skip the member sign-ins. Under **Usage → Limits**, click **Set member limits**, give the operator a $5 limit and show it under **Member limits**.

### Add an engineer while everyone watches · 2 min

**B.** Click **Users** → **Add user**. Enter **Username** `jordan.lee`, **Email** `jordan.lee@acme.example`, **First name** `Jordan` and **Last name** `Lee`. Turn on **Email verified**. Under **Groups**, select **Engineering** and confirm. Click **Create**.

**A.** Reload **Members**. Jordan makes seven. Open **Groups** → **Engineering** and show Jordan alongside Maya. No manual sync was needed.

**If Jordan is missing after 30 seconds**, click **Synchronize all users** in B and reload A. If only his group is missing, open `jordan.lee` in B and add Engineering under **Groups**.

### Give Engineering an agent · 2 min

Close extra agent tabs first. The WebSocket bridge runs at most two agent processes at once.

**A.** Click **Agents**. The built-in Thunderbolt row is listed here even though members do not see it. Click the **+** button at the top right. Its label is **Register Agent**. Keep **ACP server address** selected.

1. Type **Name** `Ops Copilot`. A blank name takes the CLI's name, `thunderbolt`. Hide the projection. From the password manager, paste `wss://<agent host>/<AGENT_PATH_SECRET>/ops-copilot` into **ACP URL**. The path contains a secret that stays visible in the field and in the saved agent's panel, so keep the projection hidden until step 3. Treat it as exposed during teardown.
2. Under **Prices**, enter **Input price** `30`, **Output price** `90` and **Cache read price** `3`. These fictional USD rates per 1M tokens make costs visible. Anthropic bills separately.
3. Under **Groups with access**, click **Add group**. Type `Engineering` in **Search groups** and select **Engineering**. Click **Register agent**. **Checking the agent…** appears, then the **Ops Copilot** heading. The check should finish well under 30 seconds. If you will register Legal Assistant, do it now with the projection still hidden. Close the agent's panel, then turn the projection back on.

**If the check fails**, close unused sessions, check the agent health URL and paste the full endpoint again. Retry once. If it still fails, skip the member chats and continue with the limit.

**If time allows**, before step 3 ends, click the **+** button again. Use **Name** `Legal Assistant`, the same prices, and give Legal and Sales access. Replace the final path segment with `legal-assistant`. Its URL carries the same secret, so keep the projection hidden through any retry. Both rows use the same Thunderbolt CLI on Anthropic. The names tell them apart in **Usage**, and Tom gets an agent to compare with.

### Cap Engineering's monthly spend · 1 min

**A.** Click **Groups** → **Engineering**. Under **Usage limit**, the control reads **No limit**. Click it, choose **Custom amount** and type `5` in **Monthly limit in dollars**. Click **Save**. The control now shows `$5` per month. It applies to every engineer without a limit of their own, including Jordan, who arrived a few minutes ago.

Click **Usage** → **Limits**. **Group limits** lists Engineering at `$5 per month`. Read the note at the top: a member's own limit wins over the group's, and the limit resets on the 1st of each month (UTC).

**If the amount is refused**, type digits only, with at most two decimals.

### Chat as Maya in Engineering · 1 min

**C.** Enter `maya.chen@acme.example` in the email field. Click **Continue** → **ACME** and sign in to Keycloak as `maya.chen`. Click **New Chat** and open the agent selector at the top. Show **Ops Copilot**.

Select it and send "Write a short checklist for rolling back a bad deploy." Let the audience watch the live answer stream.

**If Ops Copilot is missing**, check Maya's Engineering membership and **Groups with access** in A. Reload C. If the reply stalls, reload C once, send again and move on.

### Compare Tom in Sales · 1 min

**D.** Enter `tom.becker@acme.example` in the email field. Click **Continue** → **ACME** and sign in as `tom.becker`. Click **New Chat**. Tom has no Ops Copilot. With no agent shared with Sales, the agent selector does not appear at all. If you registered Legal Assistant, open the selector: it lists only **Legal Assistant**. Select it and send "Can I sign an NDA without Legal?"

**If Tom sees Ops Copilot**, check the signed-in account first. If it is Maya, use a fresh profile. Otherwise show Tom's Sales membership and check the agent's grants in A before claiming access is restricted.

### Show usage and cost · 2 min

**A.** Click **Usage** → **Overview** and reload. Read **Total cost**, **Turns**, **Input tokens** and **Output tokens**. **Daily cost by agent** shows Ops Copilot. Members never see these prices. Only turns after a price was saved use that price.

Under **Top members**, point to Maya's row. **Month to date vs limit** shows her spend against the $5 Engineering limit. Click her row. The **Engineering** badge sits beside her name, and **Limits** reads "$5 per month, set by the Engineering group." Open **Turns** and point to the Ops Copilot row: the **Agent** badge, the tokens and the cost. Usage records never include prompts or replies.

**If a row is missing**, wait a moment and reload. Rows arrive just after each reply. If **No member used an agent or model in this period.** persists, show the Engineering limit under **Limits** and move on.

### Optional · Stop a turn at the limit · 1 min

**A.** On Maya's usage page, check that her month-to-date spend is above $0.01. Usage is recorded just after each reply, so if it is lower, send her another prompt in C and reload. Click her limit control under **Limits**. It shows `$5` and **From Engineering**. Choose **Custom amount**, type `0.01` in **Monthly limit in dollars** and click **Save**. Wait until her meter shows **Limit reached**.

**C.** Send "Add a step for telling customers." Instead of an answer, Maya sees **AI usage limit reached** and "You've reached your monthly usage limit." The message also gives the reset date and tells her to ask her admin. The turn never reached the agent.

**If the reply streams anyway**, reload A and check that Maya's limit reads `$0.01` per month, then send again in C.

### Optional · Suspend Tom · 1 min

**B.** Open **Users** → **tom.becker**. Switch **Enabled** off and confirm. **A.** Reload **Members**. Tom's row shows **No access**. Open Tom's panel. Under **Sign-in methods**, ACME shows **Suspended**. **D.** Show that Tom has been signed out.

**If the status lags**, run **Synchronize all users** in B and reload A and D. If the session is still open, show only the status you can verify.

## Tear down

**Right after the demo**

- [ ] Stop the keep-warm loop. Suspend `haystack-full-idp`, `haystack-full-api` and `haystack-full-agent`. Return `haystack-full-admin` to `free` and verify the deployment.
- [ ] Delete the Anthropic demo key. Rotate `AGENT_PATH_SECRET` before any restart. Treat the projected endpoint as exposed. Clear the clipboard and close the private terminal.

**The next day, within a week at the latest**

- [ ] Remove the four custom domains and their DNS CNAMEs. Delete the `Haystack - Full Integration` Blueprint, every `haystack-full-*` resource and both environment groups.
- [ ] Delete the Anthropic demo workspace and the local baseline dump.
