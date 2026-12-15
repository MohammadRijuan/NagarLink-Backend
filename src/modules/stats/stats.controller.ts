import type { Request, Response } from "express";
import httpStatus from "http-status";
import { catchAsync } from "../../utils/catchAsync";
import { sendResponse } from "../../utils/sendResponse";
import { statsServices } from "./stats.service";

const getDashboardSummary = catchAsync(async (req: Request, res: Response) => {
  const result = await statsServices.getDashboardSummaryService(req.user!);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Dashboard summary retrieved successfully",
    data: result,
  });
});

const getPublicStats = catchAsync(async (_req: Request, res: Response) => {
  const result = await statsServices.getPublicStatsService();

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Public statistics retrieved successfully",
    data: result,
  });
});

export const statsControllers = { getDashboardSummary, getPublicStats };
