import assert = require("node:assert/strict");
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test = require("node:test");
import type { TestContext } from "node:test";
import express = require("express");
import cookieParser = require("cookie-parser");
import {
  InvitationStatus,
  PaymentStatus,
  QuotationStatus,
  Role,
  WorkStatus,
} from "../generated/prisma/enums";
import {
  createCorsMiddleware,
  enforceAllowedOrigins,
  parseFrontendOrigins,
} from "../src/config/cors";
import { authorizeAuthenticatedUser } from "../src/middlewares/authPolicy";
import {
  projectAssignmentContacts,
  projectQuotationContacts,
  projectSelectedQuotation,
  projectStaffInvitationDetail,
  projectWorkRequestContact,
} from "../src/utils/contactPrivacy";
import { prisma } from "../src/lib/prisma";
import { jwtUtils } from "../src/utils/jwt";
import { departmentRoutes } from "../src/modules/department/department.route";
import { workRequestServices } from "../src/modules/request/workRequest.service";
import { quotationServices } from "../src/modules/quotation/quotation.service";
import { staffInvitationServices } from "../src/modules/staffInvitation/staffInvitation.service";

const userRecord = (overrides: Partial<{
  isActive: boolean;
  isDeleted: boolean;
  role: Role;
}> = {}) => ({
  id: "staff-1",
  email: "staff@example.test",
  name: "Assigned Staff",
  role: Role.STAFF,
  isActive: true,
  isDeleted: false,
  ...overrides,
});

const viewer = (userId: string, role: Role) => ({
  userId,
  role,
  name: "Test User",
  email: "test@example.test",
});

function replaceMethod(
  context: TestContext,
  target: object,
  methodName: string,
  implementation: unknown,
) {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    target,
    methodName,
  );
  Object.defineProperty(target, methodName, {
    configurable: true,
    value: implementation,
    writable: true,
  });
  context.after(() => {
    if (originalDescriptor) {
      Object.defineProperty(target, methodName, originalDescriptor);
    } else {
      Reflect.deleteProperty(target, methodName);
    }
  });
}

const assignment = (paid: boolean) => ({
  id: "assignment-1",
  amount: "2200",
  advanceAmount: "330",
  staffId: "staff-1",
  citizenId: "citizen-1",
  staff: { id: "staff-1", name: "Assigned Staff", phone: "staff-phone" },
  citizen: {
    id: "citizen-1",
    name: "Assigned Citizen",
    phone: "citizen-phone",
  },
  request: {
    id: "request-1",
    phone: "request-phone",
    approvedFee: null,
    payments: paid ? [{ status: PaymentStatus.PAID }] : [],
  },
});

test("auth policy rejects missing, inactive, and deleted users", () => {
  assert.throws(
    () => authorizeAuthenticatedUser(null, []),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 401,
  );
  assert.throws(
    () =>
      authorizeAuthenticatedUser(
        userRecord({ isActive: false }),
        [Role.STAFF],
      ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 403,
  );
  assert.throws(
    () =>
      authorizeAuthenticatedUser(
        userRecord({ isDeleted: true }),
        [Role.STAFF],
      ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 403,
  );
});

test("auth policy applies the current database role and preserves valid access", () => {
  assert.throws(
    () =>
      authorizeAuthenticatedUser(
        userRecord({ role: Role.CITIZEN }),
        [Role.STAFF],
      ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 403,
  );

  assert.deepEqual(
    authorizeAuthenticatedUser(userRecord(), [Role.STAFF]),
    {
      userId: "staff-1",
      email: "staff@example.test",
      name: "Assigned Staff",
      role: Role.STAFF,
    },
  );
});

test("assignment phone projections show participant contacts and manager/admin contacts", () => {
  const unpaid = assignment(false);
  const citizenBeforePayment = projectAssignmentContacts(
    unpaid,
    viewer("citizen-1", Role.CITIZEN),
  );
  assert.equal(citizenBeforePayment.staff.phone, "staff-phone");
  assert.equal(citizenBeforePayment.request.approvedFee, "2200");
  assert.equal(citizenBeforePayment.advanceFee.toString(), "330");
  assert.equal(citizenBeforePayment.remainingFee.toString(), "1870");
  assert.equal("phone" in citizenBeforePayment.citizen, false);
  assert.equal("phone" in citizenBeforePayment.request, false);

  const paid = assignment(true);
  const citizenAfterPayment = projectAssignmentContacts(
    paid,
    viewer("citizen-1", Role.CITIZEN),
  );
  assert.equal(citizenAfterPayment.staff.phone, "staff-phone");
  assert.equal("phone" in citizenAfterPayment.citizen, false);
  assert.equal("phone" in citizenAfterPayment.request, false);

  const staffAfterPayment = projectAssignmentContacts(
    paid,
    viewer("staff-1", Role.STAFF),
  );
  assert.equal(staffAfterPayment.citizen.phone, "citizen-phone");
  assert.equal(staffAfterPayment.request.phone, "request-phone");
  assert.equal("phone" in staffAfterPayment.staff, false);

  const unrelatedManager = projectAssignmentContacts(
    paid,
    viewer("manager-1", Role.MANAGER),
  );
  assert.equal(unrelatedManager.staff.phone, "staff-phone");
  assert.equal(unrelatedManager.citizen.phone, "citizen-phone");
  assert.equal(unrelatedManager.request.phone, "request-phone");

  const unrelatedAdmin = projectAssignmentContacts(
    paid,
    viewer("admin-1", Role.ADMIN),
  );
  assert.equal(unrelatedAdmin.staff.phone, "staff-phone");
  assert.equal(unrelatedAdmin.citizen.phone, "citizen-phone");
  assert.equal(unrelatedAdmin.request.phone, "request-phone");
});

test("quotation details and selection never disclose staff phone", () => {
  const quotation = (paid: boolean) => ({
    id: "quotation-1",
    staff: {
      id: "staff-1",
      name: "Assigned Staff",
      phone: "staff-phone",
      password: "must-not-return",
    },
    request: {
      id: "request-1",
      phone: "citizen-phone",
      payments: paid ? [{ status: PaymentStatus.PAID }] : [],
      assignment: paid ? { staffId: "staff-1" } : null,
    },
  });

  const staffBeforePayment = projectQuotationContacts(
    quotation(false),
    viewer("staff-1", Role.STAFF),
  );
  assert.equal("phone" in staffBeforePayment.staff, false);
  assert.equal("password" in staffBeforePayment.staff, false);
  assert.equal("phone" in staffBeforePayment.request, false);

  const assignedStaffAfterPayment = projectQuotationContacts(
    quotation(true),
    viewer("staff-1", Role.STAFF),
  );
  assert.equal("phone" in assignedStaffAfterPayment.staff, false);
  assert.equal(assignedStaffAfterPayment.request.phone, "citizen-phone");

  const unrelatedStaffAfterPayment = projectQuotationContacts(
    quotation(true),
    viewer("staff-2", Role.STAFF),
  );
  assert.equal("phone" in unrelatedStaffAfterPayment.staff, false);
  assert.equal("phone" in unrelatedStaffAfterPayment.request, false);

  const selected = projectSelectedQuotation({
    staff: {
      id: "staff-1",
      phone: "staff-phone",
      password: "must-not-return",
    },
    request: { id: "request-1", phone: "citizen-phone" },
  });
  assert.equal("phone" in selected.staff, false);
  assert.equal("password" in selected.staff, false);
  assert.equal("phone" in selected.request, false);
});

test("work requests expose a phone only to their citizen owner", () => {
  const request = {
    id: "request-1",
    phone: "citizen-phone",
  };

  assert.deepEqual(
    projectWorkRequestContact(
      request,
      viewer("citizen-1", Role.CITIZEN),
    ),
    request,
  );
  assert.equal(
    "phone" in
      projectWorkRequestContact(
        request,
        viewer("manager-1", Role.MANAGER),
      ),
    false,
  );
  assert.equal(
    "phone" in
      projectWorkRequestContact(
        request,
        viewer("admin-1", Role.ADMIN),
      ),
    false,
  );
});

test("quotation creation requires REQUESTED request and ACCEPTED invitation", async (context) => {
  const staff = viewer("staff-1", Role.STAFF);
  let request: { id: string; status: WorkStatus } | null = null;
  let invitation: { status: InvitationStatus } | null = null;
  let existingQuotation: { id: string } | null = null;

  replaceMethod(context, prisma.workRequest, "findUnique", async () => request);
  replaceMethod(context, prisma.staffInvitation, "findUnique", async () => invitation);
  replaceMethod(context, prisma.quotation, "findFirst", async () => existingQuotation);
  replaceMethod(context, prisma.quotation, "create", async ({ data }: { data: object }) => ({
    id: "quotation-1",
    ...data,
  }));

  await assert.rejects(
    quotationServices.createQuotationService(
      { requestId: "request-1", proposedFee: 1000 },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 404,
  );

  request = { id: "request-1", status: WorkStatus.PENDING };
  await assert.rejects(
    quotationServices.createQuotationService(
      { requestId: "request-1", proposedFee: 1000 },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 400,
  );

  request = { id: "request-1", status: WorkStatus.REQUESTED };
  await assert.rejects(
    quotationServices.createQuotationService(
      { requestId: "request-1", proposedFee: 1000 },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 403,
  );

  invitation = { status: InvitationStatus.REQUESTED };
  await assert.rejects(
    quotationServices.createQuotationService(
      { requestId: "request-1", proposedFee: 1000 },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 400,
  );

  invitation = { status: InvitationStatus.REJECTED };
  await assert.rejects(
    quotationServices.createQuotationService(
      { requestId: "request-1", proposedFee: 1000 },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 400,
  );

  invitation = { status: InvitationStatus.ACCEPTED };
  const created = await quotationServices.createQuotationService(
    { requestId: "request-1", proposedFee: 1000 },
    staff,
  );
  assert.equal(created.id, "quotation-1");

  existingQuotation = { id: "existing-quotation" };
  await assert.rejects(
    quotationServices.createQuotationService(
      { requestId: "request-1", proposedFee: 1200 },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 409,
  );
});

test("staff quotation listing is owner-filtered and reports pagination", async (context) => {
  let capturedWhere: unknown;
  replaceMethod(context, prisma.quotation, "findMany", async (options: unknown) => {
    capturedWhere = (options as { where: unknown }).where;
    return [
      {
        id: "quotation-1",
        staffId: "staff-1",
        request: { id: "request-1", title: "Road repair" },
      },
    ];
  });
  replaceMethod(context, prisma.quotation, "count", async () => 1);
  replaceMethod(context, prisma, "$transaction", async (operations: unknown[]) =>
    Promise.all(operations as Promise<unknown>[]),
  );

  const result = await quotationServices.getMyQuotationsService(
    { page: "1", limit: "10" },
    viewer("staff-1", Role.STAFF),
  );
  assert.deepEqual(capturedWhere, {
    staffId: "staff-1",
  });
  assert.equal(result.data.length, 1);
  assert.deepEqual(result.meta, {
    page: 1,
    limit: 10,
    total: 1,
    totalPages: 1,
  });
});

test("quotation administrative status enforces PENDING review and approved eligibility", async (context) => {
  const admin = viewer("admin-1", Role.ADMIN);
  let statusQuotation: {
    id: string;
    status: QuotationStatus;
  } | null = null;

  replaceMethod(context, prisma.quotation, "findUnique", async () => statusQuotation);
  replaceMethod(context, prisma.workRequest, "findUnique", async () => ({
    status: WorkStatus.REQUESTED,
    selectedQuotationId: null,
  }));
  replaceMethod(context, prisma.quotation, "updateMany", async (options: {
    where: { id: string; status: QuotationStatus };
  }) => {
    if (statusQuotation?.status !== options.where.status) {
      return { count: 0 };
    }
    statusQuotation = {
      ...statusQuotation,
      status: QuotationStatus.APPROVED,
    };
    return { count: 1 };
  });
  replaceMethod(context, prisma.quotation, "findUniqueOrThrow", async () => ({
    id: "quotation-1",
    status: QuotationStatus.APPROVED,
    staff: {
      id: "staff-1",
      name: "Test Staff",
      phone: "01700000000",
    },
  }));

  statusQuotation = {
    id: "quotation-1",
    status: QuotationStatus.PENDING,
  };
  const approved = await quotationServices.updateQuotationStatusService(
    "quotation-1",
    { status: QuotationStatus.APPROVED },
    admin,
  );
  assert.equal(approved.status, QuotationStatus.APPROVED);
});

test("invitation response is conditional and rejects concurrent responses", async (context) => {
  const staff = viewer("staff-1", Role.STAFF);
  let invocationCount = 0;
  replaceMethod(context, prisma.staffInvitation, "findUnique", async () => ({
    id: "invitation-1",
    staffId: "staff-1",
    status: InvitationStatus.REQUESTED,
  }));
  replaceMethod(context, prisma.staffInvitation, "updateMany", async () => {
    invocationCount += 1;
    return { count: invocationCount === 1 ? 1 : 0 };
  });
  replaceMethod(context, prisma.staffInvitation, "findUniqueOrThrow", async () => ({
    id: "invitation-1",
    staffId: "staff-1",
    status: InvitationStatus.ACCEPTED,
  }));

  await staffInvitationServices.respondToInvitationService(
    "invitation-1",
    { status: InvitationStatus.ACCEPTED },
    staff,
  );

  await assert.rejects(
    staffInvitationServices.respondToInvitationService(
      "invitation-1",
      { status: InvitationStatus.REJECTED },
      staff,
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 409,
  );
});

test("department discovery allows Citizen, Manager, and Admin but rejects unauthenticated and Staff access", async (context) => {
  replaceMethod(context, jwtUtils, "verifyToken", (_token: string) => ({
    success: true,
    data: { userId: "current-user" },
  }));
  replaceMethod(context, prisma.user, "findUnique", async (options: {
    where: { id: string };
  }) => {
    const role = jwtUserRole;
    void options;
    return {
      id: "current-user",
      name: "Test User",
      email: "test@example.test",
      role,
      isActive: true,
      isDeleted: false,
    };
  });
  replaceMethod(context, prisma.department, "findMany", async (options: unknown) => {
    assert.deepEqual(options, {
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    return [{ id: "department-1", name: "Public Works" }];
  });

  let jwtUserRole: Role = Role.CITIZEN;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/departments", departmentRoutes);
  app.use(
    (
      error: { statusCode?: number },
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      response.status(error.statusCode ?? 500).json({
        success: false,
        statusCode: error.statusCode ?? 500,
        name: "Error",
        message: "Test error",
      });
    },
  );

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/departments`;

    const unauthenticated = await fetch(url);
    assert.equal(unauthenticated.status, 401);

    for (const role of [Role.CITIZEN, Role.MANAGER, Role.ADMIN]) {
      jwtUserRole = role;
      const response = await fetch(url, {
        headers: { authorization: "Bearer test-token" },
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body.data, [
        { id: "department-1", name: "Public Works" },
      ]);
    }

    jwtUserRole = Role.STAFF;
    const staffResponse = await fetch(url, {
      headers: { authorization: "Bearer test-token" },
    });
    assert.equal(staffResponse.status, 403);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("staff invitation detail response omits request.phone and preserves other fields", () => {
  const invitation = {
    id: "invitation-1",
    staffId: "staff-1",
    status: "REQUESTED",
    request: {
      id: "request-1",
      title: "Repair service",
      phone: "citizen-phone",
      department: { id: "department-1", name: "Public Works" },
      citizen: {
        id: "citizen-1",
        name: "Assigned Citizen",
        email: "citizen@example.test",
      },
    },
    staff: {
      id: "staff-1",
      name: "Assigned Staff",
      email: "staff@example.test",
      division: "Dhaka",
      district: "Dhaka",
      address: "Staff address",
      postalCode: "1000",
    },
  };
  const result = projectStaffInvitationDetail(invitation);

  assert.equal("phone" in result.request, false);
  assert.equal(result.request.title, "Repair service");
  assert.deepEqual(result.request.department, invitation.request.department);
  assert.deepEqual(result.request.citizen, invitation.request.citizen);
  assert.deepEqual(result.staff, invitation.staff);
});

test("work-request deletion enforces ownership and PENDING status", async (context) => {
  const citizen = {
    userId: "citizen-1",
    name: "Citizen",
    email: "citizen@example.test",
    role: Role.CITIZEN,
  };
  let existingRequest: {
    id: string;
    citizenId: string;
    status: WorkStatus;
  } | null = null;

  replaceMethod(context, prisma.workRequest, "findUnique", async () => existingRequest);
  replaceMethod(context, prisma.workRequest, "delete", async () => ({
    id: "request-1",
    status: WorkStatus.PENDING,
  }));

  await assert.rejects(
    workRequestServices.deleteWorkRequestService("missing-request", citizen),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 404,
  );

  existingRequest = {
    id: "request-1",
    citizenId: "citizen-2",
    status: WorkStatus.PENDING,
  };
  await assert.rejects(
    workRequestServices.deleteWorkRequestService("request-1", citizen),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 403,
  );

  existingRequest = {
    id: "request-1",
    citizenId: "citizen-1",
    status: WorkStatus.REQUESTED,
  };
  await assert.rejects(
    workRequestServices.deleteWorkRequestService("request-1", citizen),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 400,
  );

  existingRequest = {
    id: "request-1",
    citizenId: "citizen-1",
    status: WorkStatus.PENDING,
  };
  const deleted = await workRequestServices.deleteWorkRequestService(
    "request-1",
    citizen,
  );
  assert.equal(deleted.id, "request-1");
});

test("credentialed CORS reflects only explicitly configured frontend origins", async () => {
  const origins = parseFrontendOrigins(
    "https://nagarlink.example/",
    "https://admin.nagarlink.example, http://localhost:3000",
  );
  assert.deepEqual(origins, [
    "https://nagarlink.example",
    "https://admin.nagarlink.example",
    "http://localhost:3000",
  ]);
  assert.throws(() => parseFrontendOrigins(undefined, undefined));
  assert.throws(() =>
    parseFrontendOrigins("https://nagarlink.example/path", undefined),
  );

  const app = express();
  app.use(createCorsMiddleware(origins));
  app.use(enforceAllowedOrigins(origins));
  app.get("/resource", (_request, response) => {
    response.json({ ok: true });
  });
  app.post("/resource", (_request, response) => {
    response.json({ ok: true });
  });
  app.use((error: { statusCode?: number }, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    response.status(error.statusCode ?? 500).json({ success: false });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/resource`;
    const trusted = await fetch(url, {
      headers: { Origin: "https://nagarlink.example" },
    });
    assert.equal(
      trusted.headers.get("access-control-allow-origin"),
      "https://nagarlink.example",
    );
    assert.equal(
      trusted.headers.get("access-control-allow-credentials"),
      "true",
    );

    const untrusted = await fetch(url, {
      headers: { Origin: "https://untrusted.example" },
    });
    assert.equal(untrusted.status, 403);
    assert.equal(
      untrusted.headers.get("access-control-allow-origin"),
      null,
    );

    const trustedPreflight = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://nagarlink.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(trustedPreflight.status, 204);
    assert.equal(
      trustedPreflight.headers.get("access-control-allow-origin"),
      "https://nagarlink.example",
    );
    assert.equal(
      trustedPreflight.headers.get("access-control-allow-credentials"),
      "true",
    );
    assert.match(
      trustedPreflight.headers.get("access-control-allow-methods") ?? "",
      /POST/,
    );
    assert.match(
      trustedPreflight.headers.get("access-control-allow-headers") ?? "",
      /authorization/i,
    );

    const untrustedPreflight = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://untrusted.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(untrustedPreflight.status, 403);
    assert.equal(
      untrustedPreflight.headers.get("access-control-allow-origin"),
      null,
    );

    const blockedMutation = await fetch(url, {
      method: "POST",
      headers: { Origin: "https://untrusted.example" },
    });
    assert.equal(blockedMutation.status, 403);

    const trustedMutation = await fetch(url, {
      method: "POST",
      headers: { Origin: "https://nagarlink.example" },
    });
    assert.equal(trustedMutation.status, 200);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("feedback endpoints are mounted behind authentication", async () => {
  const previousFrontendUrl = process.env.FRONTEND_URL;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.FRONTEND_URL ??= "http://localhost:3000";
  process.env.NODE_ENV = "production";

  try {
    const { default: api } = await import("../src/app");
    const server = api.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/feedback`,
        { method: "POST" },
      );
      assert.equal(response.status, 401);
    } finally {
      server.close();
      await once(server, "close");
    }
  } finally {
    if (previousFrontendUrl === undefined) {
      delete process.env.FRONTEND_URL;
    } else {
      process.env.FRONTEND_URL = previousFrontendUrl;
    }
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  }
});


test("managers cannot force payment-driven work request statuses", async (context) => {
  const manager = viewer("manager-1", Role.MANAGER);
  replaceMethod(context, prisma.workRequest, "findUnique", async () => ({
    id: "request-1",
    status: WorkStatus.PENDING,
    selectedQuotationId: null,
  }));

  for (const status of [
    WorkStatus.ADVANCE_PAID,
    WorkStatus.ASSIGNED,
    WorkStatus.COMPLETED,
    WorkStatus.CITIZEN_ACCEPTED,
  ]) {
    await assert.rejects(
      workRequestServices.updateWorkRequestStatusService(
        "request-1",
        { status },
        manager,
      ),
      /Only REQUESTED or REJECTED/,
    );
  }
});

test("citizen decline is blocked once the advance is paid", async (context) => {
  const citizen = viewer("citizen-1", Role.CITIZEN);
  replaceMethod(context, prisma.workRequest, "findUnique", async () => ({
    id: "request-1",
    citizenId: "citizen-1",
    status: WorkStatus.CITIZEN_ACCEPTED,
    payments: [{ status: PaymentStatus.PAID, createdAt: new Date() }],
  }));

  await assert.rejects(
    workRequestServices.declineWorkRequestService("request-1", citizen),
    /already been paid/,
  );
});

test("citizen decline is blocked while a fresh payment session is open", async (context) => {
  const citizen = viewer("citizen-1", Role.CITIZEN);
  replaceMethod(context, prisma.workRequest, "findUnique", async () => ({
    id: "request-1",
    citizenId: "citizen-1",
    status: WorkStatus.CITIZEN_ACCEPTED,
    payments: [{ status: PaymentStatus.PENDING, createdAt: new Date() }],
  }));

  await assert.rejects(
    workRequestServices.declineWorkRequestService("request-1", citizen),
    /payment session is still open/,
  );
});

test("gateway callbacks bypass the browser origin allowlist, other routes do not", async (context) => {
  const origins = ["http://localhost:3000"];
  const app = express();
  app.use(createCorsMiddleware(origins));
  app.use(enforceAllowedOrigins(origins));
  app.post("/api/v1/payments/success", (_req, res) => res.status(200).send("ok"));
  app.post("/api/v1/work-request", (_req, res) => res.status(200).send("ok"));
  const server = app.listen(0);
  context.after(() => server.close());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const gatewayOrigin = "https://sandbox.sslcommerz.com";

  const callback = await fetch(`${base}/api/v1/payments/success`, {
    method: "POST",
    headers: { Origin: gatewayOrigin },
  });
  assert.equal(callback.status, 200);

  const other = await fetch(`${base}/api/v1/work-request`, {
    method: "POST",
    headers: { Origin: gatewayOrigin },
  });
  assert.equal(other.status, 403);
});
