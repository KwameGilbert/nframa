import { errorResponse, registry, successResponse } from "./registry.js";
import { idParamsSchema } from "../schemas/common.schema.js";
import { permissionsSchema } from "../schemas/role.schema.js";
import {
  roleModuleParamsSchema,
  setModulePermissionSchema,
} from "../schemas/rolePermission.schema.js";

// Per-module management — the alternative to sending a role's whole permission set to PATCH /roles/{id}.

const unauthorized = errorResponse("Missing or invalid access token");
const systemRole = errorResponse(
  "Caller lacks roles: update, or the role is a system role (can't be edited)",
);

registry.registerPath({
  method: "get",
  path: "/roles/{id}/permissions",
  tags: ["Admin - Role Permissions"],
  summary: "Get a role's permissions",
  description: "Needs roles: read.",
  security: [{ bearerAuth: [] }],
  request: {
    params: idParamsSchema,
  },
  responses: {
    200: successResponse("Role permissions retrieved successfully", permissionsSchema),
    400: errorResponse("Validation error"),
    401: unauthorized,
    403: errorResponse("Caller lacks roles: read"),
    404: errorResponse("Role not found", "Role not found: 3f2b8c1e-6d4a-4e9b-9a57-1c0d8e2f7b34"),
  },
});

registry.registerPath({
  method: "put",
  path: "/roles/{id}/permissions/{module}",
  tags: ["Admin - Role Permissions"],
  summary: "Set a role's access to one module",
  description:
    "Sets all four actions for the module; ones left out are false. All false removes the module from the role. Needs roles: update.",
  security: [{ bearerAuth: [] }],
  request: {
    params: roleModuleParamsSchema,
    body: {
      content: { "application/json": { schema: setModulePermissionSchema } },
    },
  },
  responses: {
    200: successResponse("Role permission updated successfully", permissionsSchema),
    400: errorResponse("Validation error (e.g. an unknown module)"),
    401: unauthorized,
    403: systemRole,
    404: errorResponse("Role not found", "Role not found: 3f2b8c1e-6d4a-4e9b-9a57-1c0d8e2f7b34"),
  },
});

registry.registerPath({
  method: "delete",
  path: "/roles/{id}/permissions/{module}",
  tags: ["Admin - Role Permissions"],
  summary: "Remove a role's access to one module",
  description: "Needs roles: update.",
  security: [{ bearerAuth: [] }],
  request: {
    params: roleModuleParamsSchema,
  },
  responses: {
    200: successResponse("Role permission removed successfully", permissionsSchema),
    400: errorResponse("Validation error (e.g. an unknown module)"),
    401: unauthorized,
    403: systemRole,
    404: errorResponse("Role not found", "Role not found: 3f2b8c1e-6d4a-4e9b-9a57-1c0d8e2f7b34"),
  },
});
