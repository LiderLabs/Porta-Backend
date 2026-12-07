import { query, mutation } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { resolveOrgId } from "./getOrgId";
import { requireAdminOrReceptionist, assertSameOrg } from "./authHelpers";

export const getTodayStats = query({
  args: {
    dayStart: v.optional(v.number()),
    nextDayStart: v.optional(v.number()),
    previousDayStart: v.optional(v.number()),
  },
  handler: async (ctx, { dayStart, nextDayStart, previousDayStart }) => {
    const orgId = await resolveOrgId(ctx);
    if (!orgId) {
      return {
        totalToday:     0,
        currentlyIn:    0,
        checkedOut:     0,
        totalYesterday: 0,
        walkInsToday:   0,
        scheduledToday: 0,
      };
    }

    const now = Date.now();
    const utcStartOfDay = new Date(now);
    utcStartOfDay.setUTCHours(0, 0, 0, 0);
    const startTs = dayStart ?? utcStartOfDay.getTime();
    const endTs = nextDayStart ?? startTs + 86400000;
    const yesterdayStartTs = previousDayStart ?? startTs - (endTs - startTs);
    if (
      !Number.isFinite(startTs) ||
      !Number.isFinite(endTs) ||
      !Number.isFinite(yesterdayStartTs) ||
      endTs <= startTs ||
      yesterdayStartTs >= startTs
    ) {
      throw new Error("Invalid dashboard date range");
    }

    const todayVisitors = await ctx.db
      .query("visitors")
      .withIndex("by_checkInTime", (q) =>
        q.gte("checkInTime", startTs).lt("checkInTime", endTs)
      )
      .collect();

    const yesterdayVisitors = await ctx.db
      .query("visitors")
      .withIndex("by_checkInTime", (q) =>
        q.gte("checkInTime", yesterdayStartTs).lt("checkInTime", startTs)
      )
      .collect();

    const currentVisitors = await ctx.db
      .query("visitors")
      .withIndex("by_status", (q) => q.eq("status", "IN"))
      .collect();
    const scheduledVisits = await ctx.db
      .query("scheduledVisits")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .collect();

    const filteredToday = todayVisitors.filter((visitor) => visitor.orgId === orgId);
    const filteredYesterday = yesterdayVisitors.filter((visitor) => visitor.orgId === orgId);
    const arrivedVisitsToday = scheduledVisits.filter((visit) => {
      const arrivedAt = visit.checkedInAt ?? (
        visit.status === "completed" ? visit.completedAt : undefined
      );
      return arrivedAt !== undefined && arrivedAt >= startTs && arrivedAt < endTs;
    });
    const completedVisitsToday = scheduledVisits.filter((visit) =>
      visit.status === "completed" &&
      visit.completedAt !== undefined &&
      visit.completedAt >= startTs &&
      visit.completedAt < endTs
    );
    const onsiteVisits = scheduledVisits.filter((visit) =>
      visit.status === "checked_in" || visit.status === "in_meeting"
    );
    const activeScheduledToday = scheduledVisits.filter((visit) =>
      visit.scheduledDate >= startTs &&
      visit.scheduledDate < endTs &&
      !["cancelled", "rejected", "declined", "no_show"].includes(visit.status)
    );

    const todayVisitorIds = new Set(
      filteredToday.map((visitor) => String(visitor.scheduledVisitId ?? visitor._id))
    );
    for (const visit of arrivedVisitsToday) {
      todayVisitorIds.add(String(visit._id));
    }

    const onsiteVisitorIds = new Set(
      currentVisitors
        .filter((visitor) => visitor.orgId === orgId)
        .map((visitor) => String(visitor.scheduledVisitId ?? visitor._id))
    );
    for (const visit of onsiteVisits) onsiteVisitorIds.add(String(visit._id));

    const checkedOutVisitorIds = new Set(
      filteredToday
        .filter((visitor) => visitor.status === "OUT")
        .map((visitor) => String(visitor.scheduledVisitId ?? visitor._id))
    );
    for (const visit of completedVisitsToday) checkedOutVisitorIds.add(String(visit._id));

    const yesterdayVisitorIds = new Set(
      filteredYesterday.map((visitor) => String(visitor.scheduledVisitId ?? visitor._id))
    );
    for (const visit of scheduledVisits) {
      const arrivedAt = visit.checkedInAt ?? (
        visit.status === "completed" ? visit.completedAt : undefined
      );
      if (arrivedAt !== undefined && arrivedAt >= yesterdayStartTs && arrivedAt < startTs) {
        yesterdayVisitorIds.add(String(visit._id));
      }
    }

    const walkInVisitorIds = new Set(
      filteredToday
        .filter((visitor) => !visitor.scheduledVisitId)
        .map((visitor) => String(visitor._id))
    );
    for (const visit of scheduledVisits) {
      if (
        visit.source === "walkin" &&
        visit.scheduledDate >= startTs &&
        visit.scheduledDate < endTs &&
        !["cancelled", "rejected", "declined", "no_show"].includes(visit.status)
      ) {
        walkInVisitorIds.add(String(visit._id));
      }
    }

    return {
      totalToday:     todayVisitorIds.size,
      currentlyIn:    onsiteVisitorIds.size,
      checkedOut:     checkedOutVisitorIds.size,
      totalYesterday: yesterdayVisitorIds.size,
      walkInsToday:   walkInVisitorIds.size,
      scheduledToday: activeScheduledToday.length,
    };
  },
});

export const getRecentCheckIns = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const orgId = await resolveOrgId(ctx);
    if (!orgId) return [];

    const targetLimit = limit ?? 8;
    const fetchLimit = Math.max(targetLimit * 5, 50);
    const recent = await ctx.db
      .query("visitors")
      .withIndex("by_checkInTime")
      .order("desc")
      .take(fetchLimit);

    return recent.filter((v) => v.orgId === orgId).slice(0, targetLimit);
  },
});

export const getTodayScheduled = query({
  args: {},
  handler: async (ctx) => {
    const orgId = await resolveOrgId(ctx);
    if (!orgId) return [];

    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(now);
    endOfDay.setUTCHours(23, 59, 59, 999);
    const scheduled = await ctx.db
      .query("scheduledVisits")
      .withIndex("by_scheduledDate", (q) =>
        q.gte("scheduledDate", startOfDay.getTime()).lte("scheduledDate", endOfDay.getTime())
      )
      .collect();

    return scheduled.filter((v) => v.orgId === orgId);
  },
});

export const list = query({
  args: {},
  handler: async (ctx) => {
    const orgId = await resolveOrgId(ctx);
    const all = await ctx.db.query("visitors").withIndex("by_checkInTime").order("desc").collect();
    if (!orgId) return [];
    return all.filter((v: any) => v.orgId === orgId);
  },
});

export const checkIn = mutation({
  args: {
    fullName:  v.string(),
    phone:     v.optional(v.string()),
    email:     v.optional(v.string()),
    company:   v.optional(v.string()),
    purpose:   v.optional(v.string()),
    hostId:    v.optional(v.id("staff")),
    idType:    v.optional(v.string()),
    idNumber:  v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { orgId } = await requireAdminOrReceptionist(ctx);

    // The host must belong to the receptionist's organisation.
    const host = args.hostId ? await ctx.db.get(args.hostId) : null;
    if (args.hostId) {
      if (!host) throw new Error("Host not found");
      assertSameOrg(orgId, host.orgId);
    }

    const checkInTime = Date.now();
    const visitorId = await ctx.db.insert("visitors", {
      ...args,
      orgId,
      checkInTime,
      status: "IN",
    });

    // Tell the host their walk-in visitor has arrived.
    if (host?.email) {
      await ctx.scheduler.runAfter(0, internal.email.sendHostCheckInAlert, {
        to: host.email,
        hostName: host.name,
        visitorName: args.fullName,
        visitorCompany: args.company ?? undefined,
        purpose: args.purpose ?? undefined,
        scheduledDate: checkInTime,
        checkedInAt: checkInTime,
        walkIn: true,
      });
    }

    return visitorId;
  },
});

export const checkOut = mutation({
  args: { visitorId: v.id("visitors") },
  handler: async (ctx, { visitorId }) => {
    const { orgId } = await requireAdminOrReceptionist(ctx);
    const visitor = await ctx.db.get(visitorId);
    if (!visitor) throw new Error("Visitor not found");
    assertSameOrg(orgId, visitor.orgId);

    await ctx.db.patch(visitorId, {
      status:       "OUT",
      checkOutTime: Date.now(),
    });
  },
});

