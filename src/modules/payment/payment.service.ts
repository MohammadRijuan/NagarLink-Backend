
import httpStatus from "http-status";
import { randomUUID } from "crypto";
import { Prisma } from "../../../generated/prisma/client";

import {
  AssignmentStatus,
  PaymentStatus,
  WorkStatus,
} from "../../../generated/prisma/enums";

import { prisma } from "../../lib/prisma";
import {
  assertSslCommerzConfiguration,
  createSslCommerzSession,
  isSslCommerzGatewayUrl,
  querySslCommerzTransaction,
  validateSslCommerzPayment,
} from "../../lib/sslcommerz";

import { AppError } from "../../utils/AppError";
import { RequestUser } from "../../middlewares/checkAuth";
import ICreatePayment from "./payment.interface";
import config from "../../config";

type VerifyResult =
  | { success: true; status: "PAID" }
  | { success: false; status: "UNDER_REVIEW" };

const PENDING_EXPIRY_MS = 30 * 60 * 1000;

const getConfiguredUrl = (
  base: string | undefined,
  path: string,
  name: string,
): string => {
  if (!base?.trim()) {
    throw new Error(`${name} is not configured`);
  }

  let parsed: URL;
  try {
    parsed = new URL(base.trim());
  } catch {
    throw new Error(`${name} is invalid`);
  }

  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    (config.node_env === "production" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error(`${name} must be a valid HTTPS URL in production`);
  }

  return new URL(path, parsed.origin).toString();
};

const getPaymentCallbackUrls = () => {
  const urls = {
    success: getConfiguredUrl(
      config.app_url,
      "/api/v1/payments/success",
      "APP_URL",
    ),
    failure: getConfiguredUrl(
      config.app_url,
      "/api/v1/payments/failure",
      "APP_URL",
    ),
    cancel: getConfiguredUrl(
      config.app_url,
      "/api/v1/payments/cancel",
      "APP_URL",
    ),
    ipn: getConfiguredUrl(
      config.app_url,
      "/api/v1/payments/ipn",
      "APP_URL",
    ),
  };

  if (Object.values(urls).some((url) => url.length > 255)) {
    throw new Error("Payment callback URL exceeds SSLCommerz's 255 character limit");
  }
  return urls;
};

const getFrontendPaymentUrl = (path: string) =>
  getConfiguredUrl(config.frontend_url, path, "FRONTEND_URL");

export const calculateAdvanceAmount = (
  fee: Prisma.Decimal | number | string,
) => new Prisma.Decimal(String(fee)).mul(15).div(100).toDecimalPlaces(2);

// ============================================
// HELPER: HANDLE PRISMA UNIQUE CONSTRAINT ERROR
// ============================================

const isPrismaUniqueError = (error: unknown) => {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
};

const isPrismaSerializationError = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === "P2034";

// ============================================
// CREATE PAYMENT
// ============================================

const createPaymentService = async (
  payload: ICreatePayment,
  user: RequestUser,
) => {
  let callbackUrls: ReturnType<typeof getPaymentCallbackUrls>;
  try {
    assertSslCommerzConfiguration();
    callbackUrls = getPaymentCallbackUrls();
  } catch (error) {
    console.error("[SSLCommerz] Payment configuration error:", error);
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      "Payment gateway is not configured correctly on the server",
    );
  }

  const workRequest = await prisma.workRequest.findUnique({
    where: {
      id: payload.requestId,
    },
    include: {
      selectedQuotation: true,
    },
  });

  if (!workRequest) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      "Work request not found",
    );
  }

  if (workRequest.citizenId !== user.userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      "You are not allowed to pay",
    );
  }

  if (
    !workRequest.selectedQuotation ||
    workRequest.status !== WorkStatus.CITIZEN_ACCEPTED
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "No accepted quotation found",
    );
  }

  // Check existing pending payment
  const pendingPayment = await prisma.payment.findFirst({
    where: {
      requestId: payload.requestId,
      status: PaymentStatus.PENDING,
    },
  });

  if (pendingPayment) {
    const gatewayResponse =
      pendingPayment.gatewayResponse as Record<
        string,
        unknown
      > | null;

    // Never expire a payment under manual review
    if (gatewayResponse?.reviewRequired === true) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        "Your previous payment is under review. Please wait for verification.",
      );
    }

    const paymentAge =
      Date.now() - pendingPayment.createdAt.getTime();

    if (paymentAge < PENDING_EXPIRY_MS) {
      throw new AppError(
        httpStatus.CONFLICT,
        "A payment session is already active. Please try again later.",
      );
    }

    // Do not expire a gateway session based only on local age. Reconcile with
    // the authenticated merchant API first so a late success is not lost.
    const gatewayStatus = await reconcilePaymentByTranId(
      pendingPayment.merchantInvoiceNumber,
    );
    if (gatewayStatus === "PAID") {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        "This work request has already been paid",
      );
    }
    if (gatewayStatus === "UNDER_REVIEW") {
      throw new AppError(
        httpStatus.CONFLICT,
        "Your previous payment is under review. Please wait for verification.",
      );
    }
    if (gatewayStatus !== "FAILED" && gatewayStatus !== "CANCELLED") {
      throw new AppError(
        httpStatus.CONFLICT,
        "Your previous payment is still being reconciled. Please try again later.",
      );
    }
  }

  const merchantInvoiceNumber = `NL-${randomUUID()}`;

  // Recheck the request and active-payment state in a serializable transaction.
  // The partial unique index is the final guard against concurrent creates.
  let paymentContext;

  try {
    paymentContext = await prisma.$transaction(async (tx) => {
      const currentRequest = await tx.workRequest.findUnique({
        where: { id: payload.requestId },
        include: { selectedQuotation: true },
      });

      if (!currentRequest) {
        throw new AppError(httpStatus.NOT_FOUND, "Work request not found");
      }
      if (currentRequest.citizenId !== user.userId) {
        throw new AppError(httpStatus.FORBIDDEN, "You are not allowed to pay");
      }
      if (
        !currentRequest.selectedQuotation ||
        currentRequest.status !== WorkStatus.CITIZEN_ACCEPTED
      ) {
        throw new AppError(httpStatus.CONFLICT, "Work request is no longer awaiting payment");
      }

      const paidPayment = await tx.payment.findFirst({
        where: { requestId: payload.requestId, status: PaymentStatus.PAID },
      });
      if (paidPayment) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          "This work request has already been paid",
        );
      }

      const activePayment = await tx.payment.findFirst({
        where: { requestId: payload.requestId, status: PaymentStatus.PENDING },
      });
      if (activePayment) {
        throw new AppError(
          httpStatus.CONFLICT,
          "A payment session is already active. Please try again later.",
        );
      }

      const amount = calculateAdvanceAmount(
        currentRequest.selectedQuotation.proposedFee,
      );
      if (amount.lessThan(10)) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          "Advance payment must be at least 10 BDT",
        );
      }

      const payment = await tx.payment.create({
        data: {
          requestId: payload.requestId,
          amount,
          merchantInvoiceNumber,
        },
      });

      return { payment, amount, workRequest: currentRequest };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (isPrismaUniqueError(error) || isPrismaSerializationError(error)) {
      throw new AppError(
        httpStatus.CONFLICT,
        "A payment is already pending or completed for this work request",
      );
    }

    throw error;
  }

  const { payment, amount, workRequest: currentWorkRequest } = paymentContext;

  // Create SSLCommerz session
  let session;

  try {
    session = await createSslCommerzSession({
      total_amount: amount.toFixed(2),
      currency: "BDT",
      tran_id: merchantInvoiceNumber,

      success_url: callbackUrls.success,
      fail_url: callbackUrls.failure,
      cancel_url: callbackUrls.cancel,
      ipn_url: callbackUrls.ipn,

      product_name: currentWorkRequest.title,
      product_category: "Service",
      product_profile: "general",

      cus_name: user.name,
      cus_email: user.email,
      cus_add1: currentWorkRequest.address,
      cus_city: currentWorkRequest.city,
      cus_postcode: currentWorkRequest.postalCode,
      cus_country: "Bangladesh",
      cus_phone: currentWorkRequest.phone,

      shipping_method: "NO",
    });
  } catch (error) {
    console.error(
      "[SSLCommerz] Session creation error:",
      error,
    );

    await prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: PaymentStatus.PENDING,
      },
      data: {
        status: PaymentStatus.FAILED,
        gatewayResponse: {
          error: "SSLCommerz session creation failed",
          reason: error instanceof Error ? error.message : String(error),
        },
      },
    });

    const reason = error instanceof Error ? error.message : String(error);

    if (reason === "SSLCommerz configuration is missing") {
      throw new AppError(
        httpStatus.INTERNAL_SERVER_ERROR,
        "Payment gateway is not configured on the server (set SSLCOMMERZ_STORE_ID, SSLCOMMERZ_STORE_PASSWORD and SSLCOMMERZ_BASE_URL)",
      );
    }

    throw new AppError(
      httpStatus.BAD_GATEWAY,
      `Unable to connect to SSLCommerz: ${reason}`,
    );
  }

  const gatewayUrl = session.GatewayPageURL;

  if (
    String(session.status).toUpperCase() !== "SUCCESS" ||
    !isSslCommerzGatewayUrl(gatewayUrl)
  ) {
    await prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: PaymentStatus.PENDING,
      },
      data: {
        status: PaymentStatus.FAILED,
        gatewayResponse: session as Prisma.InputJsonValue,
      },
    });

    throw new AppError(
      httpStatus.BAD_GATEWAY,
      (typeof session.failedreason === "string" && session.failedreason) ||
        "Unable to initiate SSLCommerz payment",
    );
  }

  // Save gateway response and SSLCommerz transaction
  try {
    await prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: {
          id: payment.id,
        },
        data: {
          gatewayResponse: session as Prisma.InputJsonValue,
        },
      });

      await tx.sslCommerzPayment.create({
        data: {
          paymentId: payment.id,
          tranId: merchantInvoiceNumber,
          gatewayResponse: session as Prisma.InputJsonValue,
        },
      });
    });
  } catch (error) {
    // Session creation succeeded but local persistence failed.
    // Mark payment failed only if it is still pending.
    await prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: PaymentStatus.PENDING,
      },
      data: {
        status: PaymentStatus.FAILED,
      },
    });

    throw error;
  }

  return {
    paymentId: payment.id,
    amount: amount.toFixed(2),
    paymentUrl: gatewayUrl,
  };
};

// ============================================
// VERIFY AND COMPLETE PAYMENT
// ============================================

const verifyAndCompletePayment = async (
  data: Record<string, unknown>,
): Promise<VerifyResult> => {
  const tranId = String(data.tran_id || "");
  const valId = String(data.val_id || "");

  if (!tranId || !valId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Invalid payment callback",
    );
  }

  // 1. Find payment
  const payment = await prisma.payment.findUnique({
    where: {
      merchantInvoiceNumber: tranId,
    },
    include: {
      request: {
        include: {
          selectedQuotation: true,
        },
      },
      sslcommerzPayment: true,
    },
  });

  if (!payment) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      "Payment not found",
    );
  }

  // 2. Idempotency
  if (payment.status === PaymentStatus.PAID) {
    return {
      success: true,
      status: "PAID",
    };
  }

  if (payment.status !== PaymentStatus.PENDING) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Payment is not pending",
    );
  }

  // 3. Check saved transaction ID
  if (
    payment.sslcommerzPayment &&
    payment.sslcommerzPayment.tranId !== tranId
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Transaction ID mismatch",
    );
  }

  // 4. Validate directly with SSLCommerz
  const validation = await validateSslCommerzPayment(valId);

  // 5. Verify returned transaction details
  const validStatus = ["VALID", "VALIDATED"].includes(
    String(validation.status).toUpperCase(),
  );

  const validTranId = validation.tran_id === tranId;

  const validValId = validation.val_id === valId;

  const validCurrency =
    String(validation.currency).toUpperCase() ===
    payment.currency.toUpperCase();

  let validAmount = false;

  try {
    validAmount =
      validation.amount !== undefined &&
      new Prisma.Decimal(
        String(validation.amount),
      ).equals(payment.amount);
  } catch {
    validAmount = false;
  }

  if (!config.ssl_is_live) {
    console.log("[SSLCommerz] Validation checks:", {
      tranId,
      validStatus,
      validTranId,
      validValId,
      validCurrency,
      validAmount,
      risk_level: validation.risk_level,
      risk_title: validation.risk_title,
    });
  }

  if (
    !validStatus ||
    !validTranId ||
    !validValId ||
    !validCurrency ||
    !validAmount
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "SSLCommerz transaction validation failed",
    );
  }

  // 6. Risk review
  const isRisky =
    String(validation.risk_level) === "1";

  if (isRisky && config.ssl_is_live) {
    const reviewResult = await prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: PaymentStatus.PENDING,
      },
      data: {
        gatewayResponse: {
          ...(payment.gatewayResponse as Record<
            string,
            unknown
          > | null),
          ...(validation as Record<string, unknown>),
          reviewRequired: true,
        } as Prisma.InputJsonValue,
      },
    });

    if (reviewResult.count === 0) {
      const latestPayment = await prisma.payment.findUnique({
        where: {
          id: payment.id,
        },
      });

      if (latestPayment?.status === PaymentStatus.PAID) {
        return {
          success: true,
          status: "PAID",
        };
      }

      throw new AppError(
        httpStatus.CONFLICT,
        "Payment status changed during verification",
      );
    }

    console.warn(
      `[SSLCommerz] Payment ${tranId} flagged risky, held for manual review`,
    );

    return {
      success: false,
      status: "UNDER_REVIEW",
    };
  }

  if (isRisky) {
    console.warn(
      "[SSLCommerz] Risky transaction accepted because SSL_IS_LIVE=false",
    );
  }

  if (!payment.request.selectedQuotation) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Selected quotation not found",
    );
  }

  const selectedQuotation = payment.request.selectedQuotation;

  // 7. Complete payment atomically
  await prisma.$transaction(async (tx) => {
    // Atomically change PENDING to PAID.
    // Only one callback can successfully perform this transition.
    const paymentUpdate = await tx.payment.updateMany({
      where: {
        id: payment.id,
        status: PaymentStatus.PENDING,
      },
      data: {
        status: PaymentStatus.PAID,
        paidAt: new Date(),
        gatewayResponse: validation as Prisma.InputJsonValue,
      },
    });

    if (paymentUpdate.count === 0) {
      const latestPayment = await tx.payment.findUnique({
        where: {
          id: payment.id,
        },
      });

      if (latestPayment?.status === PaymentStatus.PAID) {
        return;
      }

      throw new AppError(
        httpStatus.CONFLICT,
        "Payment status changed during verification",
      );
    }

    // Ensure the request is still waiting for payment completion.
    const requestUpdate = await tx.workRequest.updateMany({
      where: {
        id: payment.requestId,
        status: WorkStatus.CITIZEN_ACCEPTED,
        selectedQuotationId: selectedQuotation.id,
      },
      data: {
        approvedFee: selectedQuotation.proposedFee,
        status: WorkStatus.ADVANCE_PAID,
      },
    });

    if (requestUpdate.count === 0) {
      throw new AppError(
        httpStatus.CONFLICT,
        "Work request status changed during payment completion",
      );
    }

    const storeAmount = validation.store_amount
      ? new Prisma.Decimal(
          String(validation.store_amount),
        )
      : null;

    // Save SSLCommerz transaction information
    await tx.sslCommerzPayment.upsert({
      where: {
        paymentId: payment.id,
      },
      create: {
        paymentId: payment.id,
        tranId,
        valId,
        bankTranId: String(
          validation.bank_tran_id || "",
        ),
        cardType: String(validation.card_type || ""),
        cardIssuer: String(validation.card_issuer || ""),
        cardBrand: String(validation.card_brand || ""),
        cardIssuerCountry: String(
          validation.card_issuer_country || "",
        ),
        storeAmount,
        gatewayResponse: validation as Prisma.InputJsonValue,
      },
      update: {
        valId,
        bankTranId: String(
          validation.bank_tran_id || "",
        ),
        cardType: String(validation.card_type || ""),
        cardIssuer: String(validation.card_issuer || ""),
        cardBrand: String(validation.card_brand || ""),
        cardIssuerCountry: String(
          validation.card_issuer_country || "",
        ),
        storeAmount,
        gatewayResponse: validation as Prisma.InputJsonValue,
      },
    });

    // Create assignment only once
    await tx.assignment.upsert({
      where: {
        requestId: payment.requestId,
      },
      create: {
        requestId: payment.requestId,
        staffId: selectedQuotation.staffId,
        citizenId: payment.request.citizenId,
        amount: selectedQuotation.proposedFee,
        advanceAmount: payment.amount,
        status: AssignmentStatus.ONGOING,
      },
      update: {},
    });
  });

  return {
    success: true,
    status: "PAID",
  };
};

// ============================================
// SUCCESS CALLBACK
// ============================================

const paymentSuccessService = async (
  data: Record<string, unknown>,
) => {
  try {
    const result = await verifyAndCompletePayment(data);

    if (result.status === "UNDER_REVIEW") {
      return {
        redirectUrl: getFrontendPaymentUrl("/payment/under-review"),
      };
    }

    return {
      redirectUrl: getFrontendPaymentUrl("/payment/success"),
    };
  } catch (error) {
    console.error(
      "[SSLCommerz] Success callback failed:",
      error,
    );

    const statusCode = error instanceof AppError ? error.statusCode : 500;
    return {
      redirectUrl: getFrontendPaymentUrl(
        statusCode >= 500
          ? "/payment/under-review"
          : "/payment/failed",
      ),
    };
  }
};

// Query the authenticated merchant transaction API before applying any
// browser callback or IPN status. Browser form fields alone are not trusted.
const reconcilePaymentByTranId = async (tranId: string) => {
  if (!tranId) {
    throw new AppError(httpStatus.BAD_REQUEST, "Transaction ID is missing");
  }

  const payment = await prisma.payment.findUnique({
    where: { merchantInvoiceNumber: tranId },
  });

  if (!payment) {
    throw new AppError(httpStatus.NOT_FOUND, "Payment not found");
  }

  if (payment.status === PaymentStatus.PAID) return "PAID" as const;
  if (payment.status !== PaymentStatus.PENDING) return payment.status;

  const query = await querySslCommerzTransaction(tranId);
  if (query.APIConnect !== "DONE" || !Array.isArray(query.element)) {
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      "Unable to verify payment status with SSLCommerz",
    );
  }

  const transaction = query.element.find(
    (entry) => entry.tran_id === tranId,
  );
  if (!transaction) {
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      "SSLCommerz did not return the requested transaction",
    );
  }

  let amountMatches = false;
  try {
    amountMatches =
      transaction.amount !== undefined &&
      new Prisma.Decimal(String(transaction.amount)).equals(payment.amount);
  } catch {
    amountMatches = false;
  }

  const transactionCurrency = String(
    transaction.currency_type || transaction.currency || "",
  ).toUpperCase();
  if (!amountMatches || transactionCurrency !== payment.currency.toUpperCase()) {
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      "SSLCommerz transaction amount or currency did not match",
    );
  }

  const status = String(transaction.status || "").toUpperCase();
  if (status === "VALID" || status === "VALIDATED") {
    const valId = String(transaction.val_id || "");
    if (!valId) {
      throw new AppError(
        httpStatus.BAD_GATEWAY,
        "SSLCommerz did not return a validation ID",
      );
    }
    const result = await verifyAndCompletePayment({ tran_id: tranId, val_id: valId });
    return result.status;
  }

  if (status === "FAILED" || status === "CANCELLED") {
    const updated = await prisma.payment.updateMany({
      where: { id: payment.id, status: PaymentStatus.PENDING },
      data: {
        status: PaymentStatus.FAILED,
        gatewayResponse: { status, tran_id: tranId },
      },
    });

    if (updated.count === 0) {
      const latestPayment = await prisma.payment.findUnique({
        where: { id: payment.id },
      });
      return latestPayment?.status ?? PaymentStatus.PENDING;
    }
    return status;
  }

  if (status === "PENDING") return "PENDING" as const;

  throw new AppError(
    httpStatus.BAD_GATEWAY,
    "SSLCommerz returned an unrecognized transaction status",
  );
};

// ============================================
// FAILURE CALLBACK
// ============================================

const paymentFailureService = async (
  data: Record<string, unknown>,
) => {
  let status: string | undefined;
  let reconciliationFailed = false;
  try {
    status = await reconcilePaymentByTranId(String(data.tran_id || ""));
  } catch (error) {
    reconciliationFailed = true;
    console.error(
      "[SSLCommerz] Failure callback error:",
      error,
    );
  }

  if (status === "PAID") {
    return { redirectUrl: getFrontendPaymentUrl("/payment/success") };
  }
  if (status === "UNDER_REVIEW") {
    return { redirectUrl: getFrontendPaymentUrl("/payment/under-review") };
  }
  if (reconciliationFailed) {
    return { redirectUrl: getFrontendPaymentUrl("/payment/under-review") };
  }

  return {
    redirectUrl: getFrontendPaymentUrl("/payment/failed"),
  };
};

// ============================================
// CANCEL CALLBACK
// ============================================

const paymentCancelService = async (
  data: Record<string, unknown>,
) => {
  let status: string | undefined;
  let reconciliationFailed = false;
  try {
    status = await reconcilePaymentByTranId(String(data.tran_id || ""));
  } catch (error) {
    reconciliationFailed = true;
    console.error(
      "[SSLCommerz] Cancel callback error:",
      error,
    );
  }

  if (status === "PAID") {
    return { redirectUrl: getFrontendPaymentUrl("/payment/success") };
  }
  if (status === "UNDER_REVIEW") {
    return { redirectUrl: getFrontendPaymentUrl("/payment/under-review") };
  }
  if (reconciliationFailed) {
    return { redirectUrl: getFrontendPaymentUrl("/payment/under-review") };
  }

  return {
      redirectUrl: getFrontendPaymentUrl("/payment/cancelled"),
  };
};

// ============================================
// IPN
// ============================================

const paymentIpnService = async (
  data: Record<string, unknown>,
) => {
  try {
    return await reconcilePaymentByTranId(String(data.tran_id || ""));
  } catch (error) {
    console.error("[SSLCommerz] IPN processing failed:", error);
    // Return a non-2xx response so SSLCommerz can retry transient failures.
    throw error;
  }
};

// ============================================
// ADMIN / MANAGER: APPROVE REVIEWED PAYMENT
// ============================================

const approveReviewedPaymentService = async (
  paymentId: string,
) => {
  const payment = await prisma.payment.findUnique({
    where: {
      id: paymentId,
    },
    include: {
      request: {
        include: {
          selectedQuotation: true,
        },
      },
      sslcommerzPayment: true,
    },
  });

  if (!payment) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      "Payment not found",
    );
  }

  const gatewayResponse =
    payment.gatewayResponse as Record<
      string,
      unknown
    > | null;

  if (
    payment.status !== PaymentStatus.PENDING ||
    !gatewayResponse ||
    gatewayResponse.reviewRequired !== true
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Payment is not waiting for review",
    );
  }

  const quotation = payment.request.selectedQuotation;

  if (!quotation) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Selected quotation not found",
    );
  }

  await prisma.$transaction(async (tx) => {
    // Atomically approve only a pending payment
    const paymentUpdate = await tx.payment.updateMany({
      where: {
        id: payment.id,
        status: PaymentStatus.PENDING,
      },
      data: {
        status: PaymentStatus.PAID,
        paidAt: new Date(),
        gatewayResponse: {
          ...gatewayResponse,
          reviewRequired: false,
          reviewApproved: true,
        } as Prisma.InputJsonValue,
      },
    });

    if (paymentUpdate.count === 0) {
      throw new AppError(
        httpStatus.CONFLICT,
        "Payment has already been processed",
      );
    }

    // Ensure the request is still awaiting payment completion
    const requestUpdate = await tx.workRequest.updateMany({
      where: {
        id: payment.requestId,
        status: WorkStatus.CITIZEN_ACCEPTED,
        selectedQuotationId: quotation.id,
      },
      data: {
        approvedFee: quotation.proposedFee,
        status: WorkStatus.ADVANCE_PAID,
      },
    });

    if (requestUpdate.count === 0) {
      throw new AppError(
        httpStatus.CONFLICT,
        "Work request status has changed",
      );
    }

    // Create assignment only once
    await tx.assignment.upsert({
      where: {
        requestId: payment.requestId,
      },
      create: {
        requestId: payment.requestId,
        staffId: quotation.staffId,
        citizenId: payment.request.citizenId,
        amount: quotation.proposedFee,
        advanceAmount: payment.amount,
        status: AssignmentStatus.ONGOING,
      },
      update: {},
    });
  });

  return {
    success: true,
  };
};

// ============================================
// GET PAYMENT BY ID
// ============================================

const getPaymentByIdService = async (
  id: string,
  user: RequestUser,
) => {
  const payment = await prisma.payment.findUnique({
    where: {
      id,
    },
    omit: {
      gatewayResponse: true,
    },
    include: {
      sslcommerzPayment: {
        omit: {
          gatewayResponse: true,
        },
      },
      request: {
        omit: {
          phone: true,
        },
      },
    },
  });

  if (!payment) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      "Payment not found",
    );
  }

  const isOwner =
    payment.request.citizenId === user.userId &&
    user.role === "CITIZEN";

  const isAdminOrManager =
    user.role === "ADMIN" ||
    user.role === "MANAGER";

  if (!isOwner && !isAdminOrManager) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      "You cannot view this payment",
    );
  }

  return payment;
};

// ============================================
// EXPORT SERVICES
// ============================================

const getAllPaymentsService = async (
  query: { page?: string; limit?: string; status?: string },
  user: RequestUser,
) => {
  const limit = Math.min(Number(query.limit) || 10, 100);
  const page = Math.max(Number(query.page) || 1, 1);
  const validStatuses = Object.values(PaymentStatus) as string[];

  const where = {
    ...(user.role === "CITIZEN" ? { request: { citizenId: user.userId } } : {}),
    ...(query.status && validStatuses.includes(query.status)
      ? { status: query.status as PaymentStatus }
      : {}),
  };

  const [data, total] = await prisma.$transaction([
    prisma.payment.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: "desc" },
      omit: { gatewayResponse: true },
      include: {
        request: { select: { id: true, title: true, status: true } },
      },
    }),
    prisma.payment.count({ where }),
  ]);

  return {
    data,
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const paymentServices = {
  getAllPaymentsService,
  createPaymentService,
  paymentSuccessService,
  paymentFailureService,
  paymentCancelService,
  paymentIpnService,
  approveReviewedPaymentService,
  getPaymentByIdService,
};
