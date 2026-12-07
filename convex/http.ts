import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { Webhook } from "svix";

const http = httpRouter();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

async function verifyWhatsAppSignature(body: Uint8Array, signature: string, appSecret: string) {
  if (!signature.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = await crypto.subtle.sign("HMAC", key, toArrayBuffer(body));
  return constantTimeEqual(bytesToHex(new Uint8Array(digest)), signature.slice(7).toLowerCase());
}

function parseWhatsAppWebhook(payload: unknown) {
  const messages: Array<{
    phoneNumberId: string;
    id: string;
    from: string;
    timestamp: number;
    body: string;
    profileName?: string;
  }> = [];
  const statuses: Array<{ id: string; status: string }> = [];
  if (!isRecord(payload) || !Array.isArray(payload.entry)) return { messages, statuses };

  for (const entry of payload.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value)) continue;
      const value = change.value;
      const metadata = isRecord(value.metadata) ? value.metadata : {};
      const phoneNumberId = typeof metadata.phone_number_id === "string" ? metadata.phone_number_id : "";
      const contacts = Array.isArray(value.contacts) ? value.contacts.filter(isRecord) : [];

      if (Array.isArray(value.messages)) {
        for (const message of value.messages) {
          if (!isRecord(message) || typeof message.id !== "string" || typeof message.from !== "string") continue;
          const timestampSeconds = typeof message.timestamp === "string" ? Number(message.timestamp) : Number.NaN;
          if (!phoneNumberId || !Number.isFinite(timestampSeconds)) continue;
          const messageType = typeof message.type === "string" ? message.type : "unknown";
          const text = isRecord(message.text) && typeof message.text.body === "string" ? message.text.body : "";
          const contact = contacts.find((candidate) => candidate.wa_id === message.from);
          const profile = contact && isRecord(contact.profile) ? contact.profile : null;
          const profileName = profile && typeof profile.name === "string" ? profile.name : undefined;
          messages.push({
            phoneNumberId,
            id: message.id,
            from: message.from,
            timestamp: timestampSeconds * 1000,
            body: text || `[Received ${messageType} message]`,
            profileName,
          });
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const status of value.statuses) {
          if (isRecord(status) && typeof status.id === "string" && typeof status.status === "string") {
            statuses.push({ id: status.id, status: status.status });
          }
        }
      }
    }
  }
  return { messages, statuses };
}

http.route({
  path: "/clerk-webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const webhookSecret = process.env.CLERK_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return new Response("Webhook secret not configured", { status: 500 });
    }

    const svix_id = request.headers.get("svix-id");
    const svix_timestamp = request.headers.get("svix-timestamp");
    const svix_signature = request.headers.get("svix-signature");

    if (!svix_id || !svix_timestamp || !svix_signature) {
      return new Response("Missing svix headers", { status: 400 });
    }

    const payload = await request.text();
    const wh = new Webhook(webhookSecret);

    let event: { type: string; data: Record<string, unknown> };
    try {
      event = wh.verify(payload, {
        "svix-id": svix_id,
        "svix-timestamp": svix_timestamp,
        "svix-signature": svix_signature,
      }) as typeof event;
    } catch {
      return new Response("Invalid webhook signature", { status: 400 });
    }

    const { type, data } = event;

    if (type === "user.created" || type === "user.updated") {
      const emailAddresses = data.email_addresses as { email_address: string }[];
      const primaryEmailId = data.primary_email_address_id as string;
      const primaryEmail = emailAddresses.find(
        (e) => (e as unknown as { id: string }).id === primaryEmailId
      );

      const metadata = data.public_metadata as { role?: string; orgId?: string } | undefined;
      const role = (metadata?.role ?? "employee") as
        | "admin"
        | "receptionist"
        | "employee";

      const firstName = (data.first_name as string) ?? "";
      const lastName = (data.last_name as string) ?? "";

      await ctx.runMutation(internal.users.upsertFromClerk, {
        clerkUserId: data.id as string,
        name: `${firstName} ${lastName}`.trim() || (primaryEmail?.email_address ?? "").split("@")[0],
        email: (primaryEmail?.email_address ?? "").toLowerCase().trim(),
        role,
        imageUrl: (data.image_url as string) ?? undefined,
        orgId: metadata?.orgId,
      });
    }

    if (type === "user.deleted") {
      await ctx.runMutation(internal.users.deleteByClerkId, {
        clerkUserId: data.id as string,
      });
    }


    if (type === "invitation.accepted") {
      const email = ((data.email_address as string) ?? "").toLowerCase().trim();
      if (email) {
        await ctx.runMutation(internal.invites.markAccepted, { email });
        const clerkUserId = (data.user_id as string) ?? "";
        if (clerkUserId) {
          await ctx.runMutation(internal.invites.linkClerkUserInternal, { clerkUserId, email });
        }
      }
    }
    return new Response(null, { status: 200 });
  }),
});

http.route({
  path: "/whatsapp-webhook",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
    if (!verifyToken) return new Response("WhatsApp webhook verify token is not configured", { status: 500 });
    const url = new URL(request.url);
    if (
      url.searchParams.get("hub.mode") !== "subscribe" ||
      url.searchParams.get("hub.verify_token") !== verifyToken
    ) {
      return new Response("Webhook verification failed", { status: 403 });
    }
    const challenge = url.searchParams.get("hub.challenge");
    if (!challenge) return new Response("Webhook challenge is missing", { status: 400 });
    return new Response(challenge, { status: 200 });
  }),
});

http.route({
  path: "/whatsapp-webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (!appSecret) return new Response("WhatsApp app secret is not configured", { status: 500 });
    const signature = request.headers.get("x-hub-signature-256") ?? "";
    const rawBody = new Uint8Array(await request.arrayBuffer());
    if (!(await verifyWhatsAppSignature(rawBody, signature, appSecret))) {
      return new Response("Invalid WhatsApp webhook signature", { status: 401 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
    } catch {
      return new Response("Invalid JSON payload", { status: 400 });
    }
    const parsed = parseWhatsAppWebhook(payload);
    await ctx.runMutation(internal.whatsapp.processWebhook, parsed);
    return new Response(null, { status: 200 });
  }),
});

export default http;
