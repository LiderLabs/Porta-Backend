# prota-backend

Convex backend for the Porta guest management system.

## Setup
```bash
npm install
npm run dev      # start convex dev server
npm run deploy   # deploy to production
```

## WhatsApp Cloud API

The WhatsApp integration uses one Meta app/webhook and a separate business phone number and access token for each organization. Each organization admin saves its phone number ID, access token, approved appointment-template name, and language in Porta's **Admin â†’ WhatsApp setup** page. Access tokens are encrypted in Convex with `WHATSAPP_ENCRYPTION_KEY`; keep that key stable and private.

Set the webhook secrets separately in each Convex deployment (development and production):

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
npx convex env set WHATSAPP_ENCRYPTION_KEY "<generated value>"
npx convex env set WHATSAPP_APP_SECRET "<Meta app secret>"
npx convex env set WHATSAPP_VERIFY_TOKEN "<your webhook verification token>"
```

In Meta Developer settings, configure the callback URL as the deployment's `.convex.site` URL ending in `/whatsapp-webhook`, use the same `WHATSAPP_VERIFY_TOKEN`, and subscribe the app to the `messages` webhook field. All connected organizations' numbers must be authorized for that Meta app so inbound events can be verified and routed. `WHATSAPP_GRAPH_API_VERSION` can optionally override the default Graph API version.

The configured template must be approved and contain six body placeholders, in order: recipient name, event, visitor name, organization name, appointment date/time, and purpose. The public booking form offers an optional WhatsApp appointment-update opt-in. Porta sends the approved template only after a new public booking is approved and the booker opted in. Staff receive booking-approval notifications by email through Resend when their staff profile has an email address. Free-form replies can be sent from Porta only during Meta's 24-hour customer-service window; outside it, an approved template is required.

## Structure
- `convex/schema.ts`      — database schema
- `convex/visitors.ts`    — visitor/guest queries & mutations
- `convex/staff.ts`       — staff management
- `convex/users.ts`       — user management
- `convex/analytics.ts`   — analytics functions
- `convex/scheduling.ts`  — scheduling functions
- `convex/settings.ts`    — settings functions
- `convex/auth.config.ts` — Clerk auth config
- `convex/http.ts`        — HTTP endpoints (webhooks)
