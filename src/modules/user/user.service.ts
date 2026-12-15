import { Role } from "../../../generated/prisma/enums";
import { UserWhereInput } from "../../../generated/prisma/models";
import { IQuery } from "../../interfaces";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import httpStatus from "http-status";
import { IUpdateUser } from "./user.interface";
import { RequestUser } from "../../middlewares/checkAuth";

const getAllUserService = async (query: IQuery) => {
  const limit = query.limit ? Number(query.limit) : 10;
  const page = query.page ? Number(query.page) : 1;
  const skip = (page - 1) * limit;
  const sortBy = query.sortBy ? query.sortBy : "createdAt";
  const sortOrder = query.sortOrder ? query.sortOrder : "desc";

  const andConditions: UserWhereInput[] = [];

  if (query.role) {
    andConditions.push({
      role: query.role as Role,
    });
  }

  if (query.searchTerm) {
    andConditions.push({
      OR: [
        {
          name: {
            contains: query.searchTerm,
            mode: "insensitive",
          },
        },
        {
          email: {
            contains: query.searchTerm,
            mode: "insensitive",
          },
        },
      ],
    });
  }

  andConditions.push({ isDeleted: false });

  const users = await prisma.user.findMany({
    where: {
      AND: andConditions,
    },
    take: limit,
    skip,
    orderBy: { [sortBy]: sortOrder },
    omit: {
      password: true,
    },
  });

  const total = await prisma.user.count({
    where: {
      AND: andConditions,
    },
  });

  return {
    data: users,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

const getUserByIdService = async (userId: string) => {
  // Route is ADMIN-only: admins may inspect any account (never the password hash).
  const user = await prisma.user.findUnique({
    where: {
      id: userId,
    },
    omit: {
      password: true,
    },
  });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }

  return user;
};

const updateUserByIdService = async (
  userId: string,
  payload: IUpdateUser,
  actorId?: string,
) => {
  const User = await prisma.user.findUnique({
    where: {
      id: userId,
    },
  });

  if (!User) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }

  // Check deleted or inactive user
  if (User.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, "User is deleted");
  }

  if (
    actorId === userId &&
    (payload.isActive === false ||
      (payload.role !== undefined && payload.role !== User.role))
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "You cannot deactivate or change the role of your own account",
    );
  }

  const updatedUser = await prisma.user.update({
    where: {
      id: userId,
    },
    data: payload,
    omit: {
      password: true,
    },
  });

  return updatedUser;
};

const deleteUserByIdService = async (userId: string, actorId?: string) => {
  const User = await prisma.user.findUnique({
    where: {
      id: userId,
    },
  });

  if (!User) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }

  if (User.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, "User is deleted");
  }

  if (actorId === userId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "You cannot delete your own account",
    );
  }

  // Soft delete: assignments, payments and feedback reference users, so a hard
  // delete would cascade-erase financial/work history (or fail on foreign keys).
  return prisma.user.update({
    where: {
      id: userId,
    },
    data: {
      isDeleted: true,
      isActive: false,
      deletedAt: new Date(),
    },
    omit: {
      password: true,
    },
  });
};

const getAllStaffsService = async (query: IQuery) => {
  const limit = query.limit ? Number(query.limit) : 10;
  const page = query.page ? Number(query.page) : 1;
  const skip = (page - 1) * limit;
  const sortBy = query.sortBy ? query.sortBy : "createdAt";
  const sortOrder = query.sortOrder ? query.sortOrder : "desc";

  const andConditions: UserWhereInput[] = [];

  if (query.role) {
    andConditions.push({
      role: query.role as Role,
    });
  }

  if (query.searchTerm) {
    andConditions.push({
      OR: [
        {
          name: {
            contains: query.searchTerm,
            mode: "insensitive",
          },
        },
        {
          email: {
            contains: query.searchTerm,
            mode: "insensitive",
          },
        },
      ],
    });
  }

  const users = await prisma.user.findMany({
    where: {
      AND: andConditions,
      role: Role.STAFF,
      isDeleted: false,
    },
    take: limit,
    skip,
    orderBy: { [sortBy]: sortOrder },
    omit: {
      password: true,
    },
  });

  const total = await prisma.user.count({
    where: {
      AND: andConditions,
      role: Role.STAFF,
      isDeleted: false,
    },
  });

  return {
    data: users,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const userServices = {
  getAllUserService,
  updateUserByIdService,
  deleteUserByIdService,
  getUserByIdService,
  getAllStaffsService,
};
