/** Shared by the server and dependency-free admin CLI. Keep these exact, route-only grants. */
export const CLIENT_PERMISSIONS = [
  "route:POST /api/v1/messages", "route:GET /api/v1/messages", "route:GET /api/v1/messages/:id",
  "route:GET /api/v1/destinations", "route:GET /api/v1/inbound",
];
export const INBOUND_PERMISSION = "route:POST /api/v1/inbound/email";

export const DISCORD_ADMIN_PERMISSIONS = [
  "route:GET /api/v1/admin/discord", "route:POST /api/v1/admin/discord/setup",
];
