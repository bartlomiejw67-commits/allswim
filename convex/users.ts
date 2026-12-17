import { query, mutation, MutationCtx } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import { Doc } from "./_generated/dataModel";
import { getCurrentUser, requireUser, requireAdmin, requireAdminFresh, canManageAdmins, getStaffMember } from "./lib";
import { logAudit } from "./audit";
import { deleteAllFactors, deleteAllSessions } from "./security";

async function assertCanManageAdmins(ctx: MutationCtx, me: Doc<"users">) {
  if (!(await canManageAdmins(ctx, me._id))) throw new ConvexError("Role administratorów zmienia tylko właścicielka lub opiekun techniczny.");
}

// Kont z dostępem do finansów (Ola, operator) nie można zmienić ani usunąć z panelu — tylko z CLI (staff.ts).
// Inaczej kolejny administrator mógłby odciąć właścicielkę.
async function assertNotProtected(ctx: MutationCtx, user: Doc<"users">) {
  if (await getStaffMember(ctx, user._id)) throw new ConvexError("To konto jest chronione i nie można go zmienić w panelu.");
}

// Dane zalogowanego użytkownika (lub null).
export const me = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    return {
      _id: user._id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role ?? "user",
    };
  },
});

// Aktualizacja własnego profilu.
export const updateProfile = mutation({
  args: {
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    phone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    await ctx.db.patch("users", user._id, args);
  },
});

// Admin: zmiana roli użytkownika.
export const setRole = mutation({
  args: {
    userId: v.id("users"),
    role: v.union(v.literal("admin"), v.literal("user")),
  },
  handler: async (ctx, { userId, role }) => {
    const me = await requireAdminFresh(ctx);
    if (userId === me._id) {
      throw new ConvexError("Nie możesz zmienić własnej roli.");
    }
    await assertCanManageAdmins(ctx, me);
    const user = await ctx.db.get("users", userId);
    if (!user) throw new ConvexError("Nie znaleziono konta.");
    await assertNotProtected(ctx, user);
    if (role === "admin" && !user.emailVerificationTime) {
      throw new ConvexError("Ta osoba musi najpierw zalogować się i potwierdzić swój adres e-mail.");
    }
    await ctx.db.patch("users", userId, { role });
    await deleteAllSessions(ctx, userId); // nowa rola = nowe logowanie (admin od razu z drugim krokiem)
    await logAudit(ctx, { user: me, action: "user.role", target: user.email, details: role });
  },
});

// Admin: usunięcie konta użytkownika (wraz z logowaniem i przydziałami).
export const remove = mutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    const me = await requireAdminFresh(ctx);
    if (userId === me._id) {
      throw new ConvexError("Nie możesz usunąć własnego konta.");
    }
    const user = await ctx.db.get("users", userId);
    if (!user) return;
    await assertNotProtected(ctx, user);
    if (user.role === "admin") await assertCanManageAdmins(ctx, me);
    const accounts = await ctx.db
      .query("authAccounts")
      .withIndex("userIdAndProvider", (q) => q.eq("userId", userId))
      .collect();
    for (const a of accounts) await ctx.db.delete("authAccounts", a._id);
    await deleteAllSessions(ctx, userId);
    await deleteAllFactors(ctx, userId);

    // Zgłoszenia zostają (historia), ale odpinamy je od usuwanego konta.
    const enrollments = await ctx.db
      .query("enrollments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const e of enrollments) await ctx.db.patch("enrollments", e._id, { userId: undefined });

    await ctx.db.delete("users", userId);
    await logAudit(ctx, { user: me, action: "user.remove", target: user.email });
  },
});

// Admin: lista użytkowników (podstawowe dane).
export const list = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const users = await ctx.db.query("users").take(500);
    return users.map((u) => ({
      _id: u._id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      role: u.role ?? "user",
      emailVerified: !!u.emailVerificationTime,
    }));
  },
});
