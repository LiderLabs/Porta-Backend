import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { requireAdmin, requireStaffMember } from "./authHelpers";

const DAY = 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new Error("Stored WhatsApp credential is invalid");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function encryptionKey() {
  const secret = process.env.WHATSAPP_ENCRYPTION_KEY;
  if (!secret || secret.length < 32) {
    throw new Error("Set WHATSAPP_ENCRYPTION_KEY to a secret of at least 32 characters");
  }
  const material = await crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(secret)));
  return await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptToken(token: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    await encryptionKey(),
    toArrayBuffer(encoder.encode(token))
  );
  return {
    encryptionIv: bytesToHex(iv),
    encryptedAccessToken: bytesToHex(new Uint8Array(ciphertext)),
  };
}

async function decryptToken(encryptionIv: string, encryptedAccessToken: string) {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(hexToBytes(encryptionIv)) },
    await encryptionKey(),
    toArrayBuffer(hexToBytes(encryptedAccessToken))
  );
  return new TextDecoder().decode(plaintext);
}

function normalizePhone(raw: string, defaultCountryCode: string): string {
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("00")) digits = digits.slice(2);
  else if (trimmed.startsWith("+")) {
    // The plus sign marks an international number; keep its digits unchanged.
  } else if (digits.startsWith(`${defaultCountryCode}0`)) {
    digits = defaultCountryCode + digits.slice(defaultCountryCode.length + 1);
  } else if (digits.startsWith("0")) {
    digits = defaultCountryCode + digits.slice(1);
  } else if (digits.length <= 10) {
    digits = defaultCountryCode + digits;
  }
  if (digits.length < 8 || digits.length > 15) {
    throw new Error("Enter a valid WhatsApp number, including its country code");
  }
  return digits;
}

function requiredConnectionFields(args: {
  phoneNumberId: string;
  accessToken: string;
  templateName: string;
  languageCode: string;
  defaultCountryCode: string;
}) {
  const phoneNumberId = args.phoneNumberId.trim();
  const accessToken = args.accessToken.trim();
  const templateName = args.templateName.trim();
  const languageCode = args.languageCode.trim();
  const defaultCountryCode = args.defaultCountryCode.replace(/\D/g, "");
  if (!/^\d{5,30}$/.test(phoneNumberId)) throw new Error("Enter a valid Meta phone number ID");
  if (accessToken.length < 20) throw new Error("Enter a valid WhatsApp access token");
  if (!/^[a-z0-9_]{2,128}$/.test(templateName)) throw new Error("Template name must use lowercase letters, numbers, and underscores");
  if (!/^[a-z]{2}_[A-Z]{2}$/.test(languageCode)) throw new Error("Use a template language code such as en_US");
  if (!/^\d{1,3}$/.test(defaultCountryCode)) throw new Error("Enter a country calling code using digits only");
  return { phoneNumberId, accessToken, templateName, languageCode, defaultCountryCode };
}

async function metaRequest(
  phoneNumberId: string,
  accessToken: string,
  payload: Record<string, unknown>
): Promise<string> {
  const version = process.env.WHATSAPP_GRAPH_API_VERSION ?? "v23.0";
  if (!/^v\d+\.\d+$/.test(version)) throw new Error("WHATSAPP_GRAPH_API_VERSION is invalid");

  const response = await fetch(`https://graph.facebook.com/${version}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const responseText = await response.text();
  let result: { messages?: Array<{ id?: string }>; error?: { message?: string } };
  try {
    result = JSON.parse(responseText) as typeof result;
  } catch {
    throw new Error(`WhatsApp API returned an invalid response (HTTP ${response.status})`);
  }
  if (!response.ok) {
    throw new Error(result.error?.message ?? `WhatsApp API request failed (HTTP ${response.status})`);
  }
  const messageId = result.messages?.[0]?.id;
  if (!messageId) throw new Error("WhatsApp API accepted no message ID");
  return messageId;
}

export const getConnection = query({
  args: {},
  handler: async (ctx) => {
    const { orgId } = await requireAdmin(ctx);
    const connection = await ctx.db
      .query("whatsappConnections")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .first();
    if (!connection) return { connected: false };
    return {
      connected: true,
      phoneNumberId: connection.phoneNumberId,
      templateName: connection.templateName,
      languageCode: connection.languageCode,
      defaultCountryCode: connection.defaultCountryCode,
      updatedAt: connection.updatedAt,
    };
  },
});

export const saveConnection = action({
  args: {
    phoneNumberId: v.string(),
    accessToken: v.string(),
    templateName: v.string(),
    languageCode: v.string(),
    defaultCountryCode: v.string(),
  },
  handler: async (ctx, args) => {
    const { orgId } = await requireAdmin(ctx);
    const fields = requiredConnectionFields(args);
    const encrypted = await encryptToken(fields.accessToken);
    await ctx.runMutation(internal.whatsapp.saveConnectionInternal, {
      orgId,
      phoneNumberId: fields.phoneNumberId,
      templateName: fields.templateName,
      languageCode: fields.languageCode,
      defaultCountryCode: fields.defaultCountryCode,
      ...encrypted,
    });
  },
});

export const disconnect = mutation({
  args: {},
  handler: async (ctx) => {
    const { orgId } = await requireAdmin(ctx);
    const connection = await ctx.db
      .query("whatsappConnections")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .first();
    if (connection) await ctx.db.delete(connection._id);
  },
});

export const saveConnectionInternal = internalMutation({
  args: {
    orgId: v.string(),
    phoneNumberId: v.string(),
    encryptedAccessToken: v.string(),
    encryptionIv: v.string(),
    templateName: v.string(),
    languageCode: v.string(),
    defaultCountryCode: v.string(),
  },
  handler: async (ctx, args) => {
    const anotherOrg = await ctx.db
      .query("whatsappConnections")
      .withIndex("by_phone_number_id", (q) => q.eq("phoneNumberId", args.phoneNumberId))
      .first();
    if (anotherOrg && anotherOrg.orgId !== args.orgId) {
      throw new Error("That WhatsApp number is already connected to another organization");
    }

    const existing = await ctx.db
      .query("whatsappConnections")
      .withIndex("by_org", (q) => q.eq("orgId", args.orgId))
      .first();
    const values = { ...args, updatedAt: Date.now() };
    if (existing) await ctx.db.patch(existing._id, values);
    else await ctx.db.insert("whatsappConnections", values);
  },
});

export const getConnectionForOrg = internalQuery({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }) => {
    return await ctx.db
      .query("whatsappConnections")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .first();
  },
});

export const getConnectionByPhoneNumberId = internalQuery({
  args: { phoneNumberId: v.string() },
  handler: async (ctx, { phoneNumberId }) => {
    return await ctx.db
      .query("whatsappConnections")
      .withIndex("by_phone_number_id", (q) => q.eq("phoneNumberId", phoneNumberId))
      .first();
  },
});

export const listConversations = query({
  args: {},
  handler: async (ctx) => {
    const auth = await requireStaffMember(ctx);
    if (auth.role === "employee") {
      if (!auth.staff?.phone) return [];
      const connection = await ctx.db
        .query("whatsappConnections")
        .withIndex("by_org", (q) => q.eq("orgId", auth.orgId))
        .first();
      if (!connection) return [];
      const ownPhone = normalizePhone(auth.staff.phone, connection.defaultCountryCode);
      return (await ctx.db
        .query("whatsappConversations")
        .withIndex("by_org_phone", (q) => q.eq("orgId", auth.orgId).eq("contactPhone", ownPhone))
        .collect())
        .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
        .slice(0, 100);
    }
    return await ctx.db
      .query("whatsappConversations")
      .withIndex("by_org_last_message", (q) => q.eq("orgId", auth.orgId))
      .order("desc")
      .take(100);
  },
});

export const listMessages = query({
  args: { conversationId: v.id("whatsappConversations") },
  handler: async (ctx, { conversationId }) => {
    const auth = await requireStaffMember(ctx);
    const conversation = await ctx.db.get(conversationId);
    if (!conversation || conversation.orgId !== auth.orgId) throw new Error("Conversation not found");
    if (auth.role === "employee") {
      if (!auth.staff?.phone) throw new Error("Conversation not found");
      const connection = await ctx.db
        .query("whatsappConnections")
        .withIndex("by_org", (q) => q.eq("orgId", auth.orgId))
        .first();
      if (!connection || normalizePhone(auth.staff.phone, connection.defaultCountryCode) !== conversation.contactPhone) {
        throw new Error("Conversation not found");
      }
    }
    return await ctx.db
      .query("whatsappMessages")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
      .order("asc")
      .collect();
  },
});

export const unreadCount = query({
  args: {},
  handler: async (ctx) => {
    const auth = await requireStaffMember(ctx);
    if (auth.role === "employee") {
      if (!auth.staff?.phone) return 0;
      const connection = await ctx.db
        .query("whatsappConnections")
        .withIndex("by_org", (q) => q.eq("orgId", auth.orgId))
        .first();
      if (!connection) return 0;
      const ownPhone = normalizePhone(auth.staff.phone, connection.defaultCountryCode);
      const ownConversations = await ctx.db
        .query("whatsappConversations")
        .withIndex("by_org_phone", (q) => q.eq("orgId", auth.orgId).eq("contactPhone", ownPhone))
        .collect();
      return ownConversations
        .reduce((total, conversation) => total + conversation.unreadCount, 0);
    }
    const conversations = await ctx.db
      .query("whatsappConversations")
      .withIndex("by_org", (q) => q.eq("orgId", auth.orgId))
      .collect();
    return conversations.reduce((total, conversation) => total + conversation.unreadCount, 0);
  },
});

export const markRead = mutation({
  args: { conversationId: v.id("whatsappConversations") },
  handler: async (ctx, { conversationId }) => {
    const auth = await requireStaffMember(ctx);
    const conversation = await ctx.db.get(conversationId);
    if (!conversation || conversation.orgId !== auth.orgId) throw new Error("Conversation not found");
    if (auth.role === "employee") {
      if (!auth.staff?.phone) throw new Error("Add your WhatsApp number to your staff profile to access your messages");
      const connection = await ctx.db
        .query("whatsappConnections")
        .withIndex("by_org", (q) => q.eq("orgId", auth.orgId))
        .first();
      if (!connection || normalizePhone(auth.staff.phone, connection.defaultCountryCode) !== conversation.contactPhone) {
        throw new Error("Conversation not found");
      }
    }
    await ctx.db.patch(conversationId, { unreadCount: 0 });
  },
});

export const sendNotification = action({
  args: {
    phone: v.string(),
    recipientName: v.string(),
    eventName: v.string(),
    visitorName: v.string(),
    orgName: v.string(),
    appointmentDate: v.string(),
    purpose: v.string(),
    consentConfirmed: v.boolean(),
  },
  handler: async (ctx, args) => {
    if (!args.consentConfirmed) throw new Error("Confirm that the recipient agreed to receive WhatsApp messages");
    const { orgId, identity, staff } = await requireStaffMember(ctx);
    const connection = await ctx.runQuery(internal.whatsapp.getConnectionForOrg, { orgId });
    if (!connection) throw new Error("Connect this organization’s WhatsApp number in Admin → WhatsApp first");
    const phone = normalizePhone(args.phone, connection.defaultCountryCode);
    const accessToken = await decryptToken(connection.encryptionIv, connection.encryptedAccessToken);
    const displayMessage = [
      args.eventName.trim(),
      `Visitor: ${args.visitorName.trim()}`,
      `Organization: ${args.orgName.trim()}`,
      `Date/time: ${args.appointmentDate.trim()}`,
      args.purpose.trim() ? `Purpose: ${args.purpose.trim()}` : "",
    ].filter(Boolean).join("\n");
    const messageId = await metaRequest(connection.phoneNumberId, accessToken, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: phone,
      type: "template",
      template: {
        name: connection.templateName,
        language: { code: connection.languageCode },
        components: [{
          type: "body",
          parameters: [
            { type: "text", text: args.recipientName.trim() || "there" },
            { type: "text", text: args.eventName.trim() },
            { type: "text", text: args.visitorName.trim() },
            { type: "text", text: args.orgName.trim() },
            { type: "text", text: args.appointmentDate.trim() },
            { type: "text", text: args.purpose.trim() || "Not specified" },
          ],
        }],
      },
    });
    await ctx.runMutation(internal.whatsapp.recordOutbound, {
      orgId,
      phoneNumberId: connection.phoneNumberId,
      contactPhone: phone,
      contactName: args.recipientName.trim() || phone,
      message: displayMessage,
      metaMessageId: messageId,
      templateName: connection.templateName,
      senderClerkId: identity.subject,
      senderName: staff?.name ?? (identity.name as string) ?? "Staff",
      createdAt: Date.now(),
    });
    return { messageId };
  },
});

export const sendReply = action({
  args: {
    conversationId: v.id("whatsappConversations"),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const message = args.message.trim();
    if (!message) throw new Error("Message cannot be empty");
    if (message.length > 4096) throw new Error("Message is too long");
    const { orgId, identity, staff, role } = await requireStaffMember(ctx);
    const conversation = await ctx.runQuery(internal.whatsapp.getConversationForOrg, {
      conversationId: args.conversationId,
      orgId,
    });
    if (!conversation) throw new Error("Conversation not found");
    if (conversation.windowExpiresAt <= Date.now()) {
      throw new Error("The 24-hour WhatsApp reply window has closed. Send an approved template to restart the conversation.");
    }
    const connection = await ctx.runQuery(internal.whatsapp.getConnectionByPhoneNumberId, {
      phoneNumberId: conversation.phoneNumberId,
    });
    if (!connection || connection.orgId !== orgId) {
      throw new Error("Reconnect this conversation’s WhatsApp number before replying");
    }
    if (role === "employee") {
      if (!staff?.phone || normalizePhone(staff.phone, connection.defaultCountryCode) !== conversation.contactPhone) {
        throw new Error("Conversation not found");
      }
    }
    const accessToken = await decryptToken(connection.encryptionIv, connection.encryptedAccessToken);
    const metaMessageId = await metaRequest(connection.phoneNumberId, accessToken, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: conversation.contactPhone,
      type: "text",
      text: { body: message },
    });
    await ctx.runMutation(internal.whatsapp.recordOutbound, {
      orgId,
      conversationId: args.conversationId,
      phoneNumberId: connection.phoneNumberId,
      contactPhone: conversation.contactPhone,
      contactName: conversation.contactName,
      message,
      metaMessageId,
      senderClerkId: identity.subject,
      senderName: staff?.name ?? (identity.name as string) ?? "Staff",
      createdAt: Date.now(),
    });
    return { messageId: metaMessageId };
  },
});

export const getConversationForOrg = internalQuery({
  args: {
    conversationId: v.id("whatsappConversations"),
    orgId: v.string(),
  },
  handler: async (ctx, { conversationId, orgId }) => {
    const conversation = await ctx.db.get(conversationId);
    return conversation?.orgId === orgId ? conversation : null;
  },
});

export const recordOutbound = internalMutation({
  args: {
    orgId: v.string(),
    conversationId: v.optional(v.id("whatsappConversations")),
    phoneNumberId: v.string(),
    contactPhone: v.string(),
    contactName: v.string(),
    message: v.string(),
    metaMessageId: v.string(),
    templateName: v.optional(v.string()),
    senderClerkId: v.string(),
    senderName: v.string(),
    createdAt: v.number(),
  },
  handler: async (ctx, args) => {
    let conversation = args.conversationId ? await ctx.db.get(args.conversationId) : null;
    if (conversation && conversation.orgId !== args.orgId) throw new Error("Conversation not found");
    if (!conversation) {
      conversation = await ctx.db
        .query("whatsappConversations")
        .withIndex("by_org_phone", (q) => q.eq("orgId", args.orgId).eq("contactPhone", args.contactPhone))
        .first();
    }
    const conversationId = conversation
      ? conversation._id
      : await ctx.db.insert("whatsappConversations", {
          orgId: args.orgId,
          phoneNumberId: args.phoneNumberId,
          contactPhone: args.contactPhone,
          contactName: args.contactName,
          lastMessage: args.message,
          lastMessageAt: args.createdAt,
          windowExpiresAt: 0,
          unreadCount: 0,
        });
    await ctx.db.insert("whatsappMessages", {
      orgId: args.orgId,
      conversationId,
      direction: "outbound",
      message: args.message,
      createdAt: args.createdAt,
      status: "sent",
      metaMessageId: args.metaMessageId,
      templateName: args.templateName,
      senderClerkId: args.senderClerkId,
      senderName: args.senderName,
    });
    if (conversation) {
      await ctx.db.patch(conversationId, {
        phoneNumberId: args.phoneNumberId,
        contactName: args.contactName || conversation.contactName,
        lastMessage: args.message,
        lastMessageAt: args.createdAt,
      });
    }
    return conversationId;
  },
});

export const processWebhook = internalMutation({
  args: {
    messages: v.array(v.object({
      phoneNumberId: v.string(),
      id: v.string(),
      from: v.string(),
      timestamp: v.number(),
      body: v.string(),
      profileName: v.optional(v.string()),
    })),
    statuses: v.array(v.object({
      id: v.string(),
      status: v.string(),
    })),
  },
  handler: async (ctx, { messages, statuses }) => {
    for (const incoming of messages) {
      const connection = await ctx.db
        .query("whatsappConnections")
        .withIndex("by_phone_number_id", (q) => q.eq("phoneNumberId", incoming.phoneNumberId))
        .first();
      if (!connection) {
        console.warn("Ignoring WhatsApp webhook for unconfigured phone number ID");
        continue;
      }
      const existingMessage = await ctx.db
        .query("whatsappMessages")
        .withIndex("by_meta_message_id", (q) => q.eq("metaMessageId", incoming.id))
        .first();
      if (existingMessage) continue;

      const phone = incoming.from.replace(/\D/g, "");
      const conversation = await ctx.db
        .query("whatsappConversations")
        .withIndex("by_org_phone", (q) => q.eq("orgId", connection.orgId).eq("contactPhone", phone))
        .first();
      const receivedAt = incoming.timestamp;
      const name = incoming.profileName?.trim();
      const conversationId = conversation
        ? conversation._id
        : await ctx.db.insert("whatsappConversations", {
            orgId: connection.orgId,
            phoneNumberId: incoming.phoneNumberId,
            contactPhone: phone,
            contactName: name || phone,
            lastMessage: incoming.body,
            lastMessageAt: receivedAt,
            windowExpiresAt: receivedAt + DAY,
            unreadCount: 1,
          });
      await ctx.db.insert("whatsappMessages", {
        orgId: connection.orgId,
        conversationId,
        direction: "inbound",
        message: incoming.body,
        createdAt: receivedAt,
        status: "received",
        metaMessageId: incoming.id,
      });
      if (conversation) {
        await ctx.db.patch(conversationId, {
          phoneNumberId: incoming.phoneNumberId,
          contactName: name || conversation.contactName,
          lastMessage: incoming.body,
          lastMessageAt: receivedAt,
          windowExpiresAt: receivedAt + DAY,
          unreadCount: conversation.unreadCount + 1,
        });
      }
    }

    for (const status of statuses) {
      const message = await ctx.db
        .query("whatsappMessages")
        .withIndex("by_meta_message_id", (q) => q.eq("metaMessageId", status.id))
        .first();
      if (message) await ctx.db.patch(message._id, { status: status.status });
    }
  },
});
