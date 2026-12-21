import { signToken } from "../middlewares/auth.middleware.js";
import { attachStaffPermissions, publicStaffPermissions } from "./staff-access.js";

export async function publicUser(u, addresses = undefined) {
  const user = await attachStaffPermissions(u);
  const list = addresses?.map((a) => ({
    id: a.id,
    label: a.label,
    street: a.street,
    townshipId: a.townshipId,
    location: a.location,
    isDefault: a.isDefault,
  }));
  return {
    id: user.id,
    role: user.role,
    name: user.name,
    phone: user.phone,
    email: user.email,
    /** Default delivery line (AuthUser.location) */
    address: user.address ?? null,
    location: user.address ?? null,
    townshipId: user.townshipId ?? null,
    shopId: user.shopId,
    active: user.active !== false,
    ...(user.role === "staff"
      ? { permissions: publicStaffPermissions(user) }
      : {}),
    ...(list ? { addresses: list } : {}),
  };
}

/** Registered account JWT (buyer / merchant / staff / admin / super_admin) */
export async function issueSession(user, addresses = undefined, extras = {}) {
  const token = signToken(
    {
      kind: "user",
      sub: user.id,
      role: user.role,
      shopId: user.shopId ?? undefined,
      name: user.name,
      ...(extras.jti ? { jti: extras.jti } : {}),
      ...(extras.impersonatedBy
        ? { impersonatedBy: extras.impersonatedBy }
        : {}),
    },
    extras.expiresIn ? { expiresIn: extras.expiresIn } : {},
  );
  return {
    token,
    user: await publicUser(user, addresses ?? user.addresses),
    ...(extras.jti ? { sessionId: extras.jti } : {}),
  };
}

/**
 * One-time / QR guest JWT — no User row.
 * Clients use this for pricing context + placing guest orders.
 */
export function issueGuestSession({
  phone,
  shopId,
  b2bAllowed,
  b2cEnabled,
  b2bEnabled,
  listingMode,
  portfolioOnly,
  canOrder,
  name,
}) {
  const canSeeB2b = Boolean(b2bEnabled);
  const canSeeB2c = Boolean(b2cEnabled);
  const token = signToken({
    kind: "guest",
    phone,
    shopId,
    b2bAllowed: Boolean(b2bAllowed),
    name: name || undefined,
  });
  return {
    token,
    guest: {
      kind: "guest",
      phone,
      shopId,
      name: name || null,
      channels: {
        listingMode: listingMode || "b2c",
        portfolioOnly: Boolean(portfolioOnly),
        canOrder: canOrder !== false && !portfolioOnly,
        b2cEnabled: canSeeB2c,
        b2bEnabled: canSeeB2b,
        showBoth: canSeeB2c && canSeeB2b,
      },
    },
  };
}
