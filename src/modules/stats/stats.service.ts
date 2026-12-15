import {
  AssignmentStatus,
  PaymentStatus,
  Role,
  StaffApplicationStatus,
} from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import type { RequestUser } from "../../middlewares/checkAuth";

type Counts = Record<string, number>;

const toCounts = (rows: Array<{ status?: string; role?: string; _count: { _all: number } }>): Counts => {
  const out: Counts = {};
  for (const row of rows) {
    out[(row.status ?? row.role) as string] = row._count._all;
  }
  return out;
};

const sumPaid = async (where: object = {}) => {
  const result = await prisma.payment.aggregate({
    where: { status: PaymentStatus.PAID, ...where },
    _sum: { amount: true },
    _count: { _all: true },
  });
  return {
    totalAdvancePaid: Number(result._sum.amount ?? 0),
    paidPayments: result._count._all,
  };
};

const getDashboardSummaryService = async (user: RequestUser) => {
  if (user.role === Role.CITIZEN) {
    const [requests, assignments, paid, feedbackGiven] = await Promise.all([
      prisma.workRequest.groupBy({
        by: ["status"],
        where: { citizenId: user.userId },
        _count: { _all: true },
      }),
      prisma.assignment.groupBy({
        by: ["status"],
        where: { citizenId: user.userId },
        _count: { _all: true },
      }),
      sumPaid({ request: { citizenId: user.userId } }),
      prisma.feedback.count({ where: { citizenId: user.userId } }),
    ]);

    const completed = await prisma.assignment.count({
      where: { citizenId: user.userId, status: AssignmentStatus.COMPLETED },
    });

    return {
      role: user.role,
      requestsByStatus: toCounts(requests),
      assignmentsByStatus: toCounts(assignments),
      awaitingFeedback: Math.max(completed - feedbackGiven, 0),
      ...paid,
    };
  }

  if (user.role === Role.STAFF) {
    const [invitations, quotations, assignments, rating] = await Promise.all([
      prisma.staffInvitation.groupBy({
        by: ["status"],
        where: { staffId: user.userId },
        _count: { _all: true },
      }),
      prisma.quotation.groupBy({
        by: ["status"],
        where: { staffId: user.userId },
        _count: { _all: true },
      }),
      prisma.assignment.groupBy({
        by: ["status"],
        where: { staffId: user.userId },
        _count: { _all: true },
      }),
      prisma.feedback.aggregate({
        where: { assignment: { staffId: user.userId } },
        _avg: { rating: true },
        _count: { _all: true },
      }),
    ]);

    return {
      role: user.role,
      invitationsByStatus: toCounts(invitations),
      quotationsByStatus: toCounts(quotations),
      assignmentsByStatus: toCounts(assignments),
      averageRating: rating._avg.rating
        ? Math.round(rating._avg.rating * 10) / 10
        : null,
      feedbackCount: rating._count._all,
    };
  }

  // MANAGER / ADMIN
  const [
    requests,
    quotations,
    assignments,
    invitations,
    pendingApplications,
    paymentsUnderReview,
    paid,
    activeStaff,
    users,
  ] = await Promise.all([
    prisma.workRequest.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.quotation.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.assignment.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.staffInvitation.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.staffApplication.count({
      where: { status: StaffApplicationStatus.PENDING },
    }),
    prisma.payment.count({
      where: {
        status: PaymentStatus.PENDING,
        gatewayResponse: { path: ["reviewRequired"], equals: true },
      },
    }),
    sumPaid(),
    prisma.user.count({
      where: { role: Role.STAFF, isActive: true, isDeleted: false },
    }),
    user.role === Role.ADMIN
      ? prisma.user.groupBy({
          by: ["role"],
          where: { isDeleted: false },
          _count: { _all: true },
        })
      : Promise.resolve(null),
  ]);

  return {
    role: user.role,
    requestsByStatus: toCounts(requests),
    quotationsByStatus: toCounts(quotations),
    assignmentsByStatus: toCounts(assignments),
    invitationsByStatus: toCounts(invitations),
    pendingStaffApplications: pendingApplications,
    paymentsUnderReview,
    activeStaff,
    ...paid,
    ...(users ? { usersByRole: toCounts(users) } : {}),
  };
};

const getPublicStatsService = async () => {
  const [completedJobs, activeStaff, departments, citizens, rating] =
    await Promise.all([
      prisma.assignment.count({
        where: { status: AssignmentStatus.COMPLETED },
      }),
      prisma.user.count({
        where: { role: Role.STAFF, isActive: true, isDeleted: false },
      }),
      prisma.department.count(),
      prisma.user.count({
        where: { role: Role.CITIZEN, isActive: true, isDeleted: false },
      }),
      prisma.feedback.aggregate({
        _avg: { rating: true },
        _count: { _all: true },
      }),
    ]);

  return {
    completedJobs,
    activeStaff,
    departments,
    citizens,
    averageRating: rating._avg.rating
      ? Math.round(rating._avg.rating * 10) / 10
      : null,
    reviews: rating._count._all,
  };
};

export const statsServices = {
  getDashboardSummaryService,
  getPublicStatsService,
};
