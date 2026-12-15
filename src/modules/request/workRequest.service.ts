import { PaymentStatus, Role, WorkStatus } from "../../../generated/prisma/enums";
import { WorkRequestWhereInput } from "../../../generated/prisma/models";
import { IQuery } from "../../interfaces";
import { prisma } from "../../lib/prisma";
import { RequestUser } from "../../middlewares/checkAuth";
import { AppError } from "../../utils/AppError";
import { projectWorkRequestContact } from "../../utils/contactPrivacy";
import {
  ICreateWorkRequest,
  IUpdateWorkRequest,
  IUpdateWorkRequestStatus,
} from "./workRequest.interface";
import httpStatus from "http-status";
const createWorkRequestService = async (
  payload: ICreateWorkRequest,
  user: RequestUser,
) => {
  const citizen = await prisma.user.findUnique({
    where: {
      id: user.userId,
    },
  });

  if (!citizen) {
    throw new AppError(httpStatus.NOT_FOUND, "Citizen not found");
  }

  const division = payload.division || citizen.division;
  const city = payload.city || citizen.district;
  const postalCode = payload.postalCode || citizen.postalCode;
  const address = payload.address || citizen.address;
  const phone = payload.phone || citizen.phone;

  if (!division || !city || !postalCode || !address || !phone) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Please provide your complete address and contact information",
    );
  }

  const existingRequest = await prisma.workRequest.findFirst({
    where: {
      citizenId: user.userId,
      title: payload.title,
      description: payload.description,
      departmentId: payload.departmentId,
      division,
      city,
      postalCode,
      address,
      phone,
      status: WorkStatus.PENDING,
    },
  });

  if (existingRequest) {
    throw new AppError(
      httpStatus.CONFLICT,
      "You have already submitted this request",
    );
  }

  const workRequest = await prisma.workRequest.create({
    data: {
      title: payload.title,
      description: payload.description,
      departmentId: payload.departmentId,
      division,
      city,
      postalCode,
      address,
      phone,
      citizenId: user.userId,
    },
    omit: {
      citizenId: true,
      departmentId: true,
    },
    include: {
      citizen: {
        select: {
          name: true,
          email: true,
          role: true,
        },
      },
      department: true,
    },
  });

  return workRequest;
};

const getAllWorkRequestsService = async (query: IQuery, user: RequestUser) => {
  const limit = query.limit ? Number(query.limit) : 10;
  const page = query.page ? Number(query.page) : 1;
  const skip = (page - 1) * limit;

  const andConditions: WorkRequestWhereInput[] = [];

  // Citizen can see only their own requests
  if (user.role === Role.CITIZEN) {
    andConditions.push({
      citizenId: user.userId,
    });
  }

  // Search by title or description
  if (query.searchTerm) {
    andConditions.push({
      OR: [
        {
          title: {
            contains: query.searchTerm as string,
            mode: "insensitive",
          },
        },
        {
          description: {
            contains: query.searchTerm as string,
            mode: "insensitive",
          },
        },
      ],
    });
  }

  // Filter by status
  if (query.status) {
    andConditions.push({
      status: query.status as WorkStatus,
    });
  }

  const whereConditions: WorkRequestWhereInput =
    andConditions.length > 0 ? { AND: andConditions } : {};

  const result = await prisma.workRequest.findMany({
    where: whereConditions,
    skip,
    take: limit,
    orderBy: {
      [query.sortBy || "createdAt"]: query.sortOrder || "desc",
    },
    omit: {
      citizenId: true,
      departmentId: true,
    },
    include: {
      citizen: {
        select: {
          name: true,
          email: true,
          role: true,
        },
      },
      department: true,
    },
  });

  const total = await prisma.workRequest.count({
    where: whereConditions,
  });

  return {
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data: result.map((request) =>
      projectWorkRequestContact(request, user),
    ),
  };
};

const getWorkRequestByIdService = async (id: string, user: RequestUser) => {
  const workRequest = await prisma.workRequest.findUnique({
    where: {
      id,
    },
    omit: {
      citizenId: true,
      departmentId: true,
    },
    include: {
      citizen: {
        select: {
          id: true,
          name: true,
          role: true,
        },
      },
      department: true,
      quotations: {
        // Citizens compare only manager-approved quotations; managers/admins
        // see every quotation. Staff identity is limited to id + name.
        ...(user.role === Role.CITIZEN
          ? { where: { status: "APPROVED" as const } }
          : {}),
        include: { staff: { select: { id: true, name: true } } },
        orderBy: { proposedFee: "asc" },
      },
      staffInvitations: {
        include: { staff: { select: { id: true, name: true } } },
      },
      payments: true,
    },
  });

  if (!workRequest) {
    throw new AppError(httpStatus.NOT_FOUND, "Work request not found");
  }

  // Citizen can only view their own request
  if (user.role === Role.CITIZEN && workRequest.citizen.id !== user.userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      "You are not allowed to view this work request",
    );
  }

  return projectWorkRequestContact(workRequest, user);
};

const updateWorkRequestService = async (
  id: string,
  payload: IUpdateWorkRequest,
  user: RequestUser,
) => {
  const workRequest = await prisma.workRequest.findFirst({
    where: {
      id,
      citizenId: user.userId,
    },
  });

  if (!workRequest) {
    throw new AppError(httpStatus.NOT_FOUND, "Work request not found");
  }

  if (workRequest.status !== WorkStatus.PENDING) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "You cannot update this request anymore",
    );
  }

  const result = await prisma.workRequest.update({
    where: {
      id,
    },
    data: payload,
    omit: {
      citizenId: true,
    },
    include: {
      citizen: {
        select: {
          id: true,
          name: true,
          role: true,
        },
      },
      department: true,
    },
  });

  return result;
};

const updateWorkRequestStatusService = async (
  id: string,
  payload: IUpdateWorkRequestStatus,
  user: RequestUser,
) => {
  const workRequest = await prisma.workRequest.findUnique({
    where: {
      id,
    },
  });

  if (!workRequest) {
    throw new AppError(httpStatus.NOT_FOUND, "Work request not found");
  }
  

  // Managers/admins may only open a request for quotations or reject it.
  // PAID / ASSIGNED / COMPLETED etc. are set exclusively by the workflow
  // (payment verification, assignment review) and can never be forced here.
  if (
    payload.status !== WorkStatus.REQUESTED &&
    payload.status !== WorkStatus.REJECTED
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Only REQUESTED or REJECTED can be set manually; other statuses are driven by the workflow",
    );
  }

  const canChange =
    workRequest.status === WorkStatus.PENDING ||
    (workRequest.status === WorkStatus.REQUESTED &&
      payload.status === WorkStatus.REJECTED &&
      !workRequest.selectedQuotationId);

  if (!canChange || workRequest.status === payload.status) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Work request status cannot be changed",
    );
  }

  if (payload.status === WorkStatus.REJECTED && !payload.rejectionReason) {
    throw new AppError(httpStatus.BAD_REQUEST, "Rejection reason is required");
  }

  const result = await prisma.workRequest.update({
    where: {
      id,
    },
    data: {
      status: payload.status,
      rejectionReason:
        payload.status === WorkStatus.REJECTED ? payload.rejectionReason! : null,
    },
    omit: {
      citizenId: true,
    },
    include: {
      citizen: {
        select: {
          id: true,
          name: true,
          role: true,
        },
      },
      department: true,
    },
  });

  return projectWorkRequestContact(result, user);
};

const PAYMENT_SESSION_WINDOW_MS = 30 * 60 * 1000;

// Citizen walks away: no quotation suits them, or they changed their mind
// after selecting one but before paying the advance.
const declineWorkRequestService = async (id: string, user: RequestUser) => {
  const workRequest = await prisma.workRequest.findUnique({
    where: { id },
    include: { payments: true },
  });

  if (!workRequest) {
    throw new AppError(httpStatus.NOT_FOUND, "Work request not found");
  }

  if (workRequest.citizenId !== user.userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      "You are not allowed to decline this work request",
    );
  }

  if (
    workRequest.status !== WorkStatus.REQUESTED &&
    workRequest.status !== WorkStatus.CITIZEN_ACCEPTED
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Only requests that are waiting for your decision can be declined",
    );
  }

  if (workRequest.payments.some((p) => p.status === PaymentStatus.PAID)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "An advance has already been paid for this request",
    );
  }

  const activeSession = workRequest.payments.find(
    (p) =>
      p.status === PaymentStatus.PENDING &&
      Date.now() - p.createdAt.getTime() < PAYMENT_SESSION_WINDOW_MS,
  );

  if (activeSession) {
    throw new AppError(
      httpStatus.CONFLICT,
      "A payment session is still open. Finish or cancel it at the gateway, then try again.",
    );
  }

  return prisma.$transaction(async (tx) => {
    await tx.payment.updateMany({
      where: { requestId: id, status: PaymentStatus.PENDING },
      data: { status: PaymentStatus.FAILED },
    });

    await tx.quotation.updateMany({
      where: { requestId: id, status: { in: ["PENDING", "APPROVED"] } },
      data: { status: "REJECTED" },
    });

    return tx.workRequest.update({
      where: { id },
      data: { status: WorkStatus.CITIZEN_DECLINED },
      omit: { citizenId: true },
      include: { department: true },
    });
  });
};

const deleteWorkRequestService = async (
  id: string,
  user: RequestUser
) => {
  const workRequest = await prisma.workRequest.findUnique({
    where: { id },
  });

  if (!workRequest) {
    throw new AppError(httpStatus.NOT_FOUND, "Work request not found");
  }

  if (workRequest.citizenId !== user.userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      "You are not allowed to delete this work request"
    );
  }

  if (workRequest.status !== WorkStatus.PENDING) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "You cannot delete this work request anymore"
    );
  }

  const result = await prisma.workRequest.delete({
    where: { id },
    omit: { citizenId: true },
    include: {
      department: true,
    },
  });

  return result;
};

export const workRequestServices = {
  createWorkRequestService,
  getAllWorkRequestsService,
  getWorkRequestByIdService,
  updateWorkRequestService,
  updateWorkRequestStatusService,
  declineWorkRequestService,
  deleteWorkRequestService,
};
