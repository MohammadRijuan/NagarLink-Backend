import assert = require("node:assert/strict");
import test = require("node:test");
import type { TestContext } from "node:test";
import { prisma } from "../src/lib/prisma";
import config from "../src/config";
import {
  createSslCommerzSession,
  getSslCommerzBaseUrl,
} from "../src/lib/sslcommerz";
import { paymentServices, calculateAdvanceAmount } from "../src/modules/payment/payment.service";
import { AppError } from "../src/utils/AppError";
import { Role, WorkStatus } from "../generated/prisma/enums";

const SANDBOX_URL = "https://sandbox.sslcommerz.com";

function replaceMethod(
  context: TestContext,
  target: object,
  methodName: string,
  implementation: unknown,
) {
  const original = Object.getOwnPropertyDescriptor(target, methodName);
  Object.defineProperty(target, methodName, {
    configurable: true,
    value: implementation,
    writable: true,
  });
  context.after(() => {
    if (original) Object.defineProperty(target, methodName, original);
    else Reflect.deleteProperty(target, methodName);
  });
}

function setSandboxConfig(context: TestContext) {
  const original = {
    ssl_base_url: config.ssl_base_url,
    ssl_store_id: config.ssl_store_id,
    ssl_store_password: config.ssl_store_password,
    ssl_is_live: config.ssl_is_live,
    app_url: config.app_url,
    frontend_url: config.frontend_url,
    node_env: config.node_env,
  };
  Object.assign(config, {
    ssl_base_url: SANDBOX_URL,
    ssl_store_id: "sandbox-store-test",
    ssl_store_password: "sandbox-password-test",
    ssl_is_live: false,
    app_url: "http://localhost:5000/",
    frontend_url: "http://localhost:3000/",
    node_env: "test",
  });
  context.after(() => Object.assign(config, original));
}

const citizen = {
  userId: "citizen-1",
  name: "Test Citizen",
  email: "citizen@example.test",
  role: Role.CITIZEN,
};

const workRequest = (overrides: Record<string, unknown> = {}) => ({
  id: "request-1",
  citizenId: citizen.userId,
  title: "Repair a road",
  address: "Dhaka",
  city: "Dhaka",
  postalCode: "1207",
  phone: "01700000000",
  status: WorkStatus.CITIZEN_ACCEPTED,
  selectedQuotation: {
    id: "quotation-1",
    proposedFee: "1000.00",
    staffId: "staff-1",
  },
  ...overrides,
});

function replacePaymentTransaction(
  context: TestContext,
  request = workRequest(),
  onCreate: (args: unknown) => void = () => undefined,
) {
  replaceMethod(
    context,
    prisma,
    "$transaction",
    async (callback: unknown) => {
      const txMock = {
        workRequest: {
          findUnique: async () => request,
          updateMany: async () => ({ count: 1 }),
        },
        payment: {
          findFirst: async () => null,
          findUnique: async () => null,
          create: async (args: unknown) => {
            onCreate(args);
            return { id: "payment-1" };
          },
          update: async () => ({}),
          updateMany: async () => ({ count: 1 }),
        },
        sslCommerzPayment: {
          create: async () => ({}),
          upsert: async () => ({}),
        },
        assignment: { upsert: async () => ({}) },
      };
      return (callback as (tx: typeof txMock) => Promise<unknown>)(txMock);
    },
  );
}

test("sandbox configuration selects the official sandbox origin", (context) => {
  setSandboxConfig(context);
  assert.equal(getSslCommerzBaseUrl(), SANDBOX_URL);
});

test("sandbox configuration rejects live or non-HTTPS endpoints", (context) => {
  setSandboxConfig(context);
  config.ssl_base_url = "https://securepay.sslcommerz.com";
  assert.throws(() => getSslCommerzBaseUrl(), /does not match the configured mode/);

  config.ssl_base_url = "http://sandbox.sslcommerz.com";
  assert.throws(() => getSslCommerzBaseUrl(), /does not match the configured mode/);
});

test("session creation posts credentials and form data to the official v4 endpoint", async (context) => {
  setSandboxConfig(context);
  let requestUrl = "";
  let form: URLSearchParams | undefined;
  replaceMethod(context, globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requestUrl = String(input);
    form = new URLSearchParams(String(init?.body));
    return new Response(JSON.stringify({
      status: "SUCCESS",
      GatewayPageURL: `${SANDBOX_URL}/gwprocess/v4/gateway.php?Q=test-session`,
    }), { status: 200 });
  });

  await createSslCommerzSession({ total_amount: "150.00", currency: "BDT" });
  assert.equal(requestUrl, `${SANDBOX_URL}/gwprocess/v4/api.php`);
  assert.equal(form?.get("store_id"), "sandbox-store-test");
  assert.equal(form?.get("store_passwd"), "sandbox-password-test");
  assert.equal(form?.get("total_amount"), "150.00");
});

test("non-retryable provider 4xx responses are not retried", async (context) => {
  setSandboxConfig(context);
  let calls = 0;
  replaceMethod(context, globalThis, "fetch", async () => {
    calls += 1;
    return new Response("{}", { status: 400 });
  });

  await assert.rejects(
    createSslCommerzSession({ total_amount: "150.00" }),
    /returned HTTP 400/,
  );
  assert.equal(calls, 1);
});

test("transient connection errors get one bounded retry", async (context) => {
  setSandboxConfig(context);
  let calls = 0;
  replaceMethod(context, globalThis, "fetch", async () => {
    calls += 1;
    if (calls === 1) {
      throw Object.assign(new Error("temporary connection failure"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      });
    }
    return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 });
  });

  const result = await createSslCommerzSession({ total_amount: "150.00" });
  assert.equal(result.status, "SUCCESS");
  assert.equal(calls, 2);
});

test("5xx provider responses get one bounded retry", async (context) => {
  setSandboxConfig(context);
  let calls = 0;
  replaceMethod(context, globalThis, "fetch", async () => {
    calls += 1;
    return calls === 1
      ? new Response("{}", { status: 503 })
      : new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 });
  });

  const result = await createSslCommerzSession({ total_amount: "150.00" });
  assert.equal(result.status, "SUCCESS");
  assert.equal(calls, 2);
});

test("advance payment calculation uses exact decimal 15 percent", () => {
  assert.equal(calculateAdvanceAmount("1000.00").toFixed(2), "150.00");
  assert.equal(calculateAdvanceAmount("149.99").toFixed(2), "22.50");
});

test("payment creation uses the server amount and normalized callback URLs", async (context) => {
  setSandboxConfig(context);
  let storedAmount = "";
  let callbackUrl = "";
  replaceMethod(context, prisma.workRequest, "findUnique", async () => workRequest());
  replaceMethod(context, prisma.payment, "findFirst", async () => null);
  replaceMethod(context, prisma.payment, "updateMany", async () => ({ count: 1 }));
  replacePaymentTransaction(context, workRequest(), (args) => {
    const data = (args as { data: { amount: { toFixed: (digits: number) => string } } }).data;
    storedAmount = data.amount.toFixed(2);
  });
  replaceMethod(context, globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body));
    callbackUrl = form.get("success_url") ?? "";
    return new Response(JSON.stringify({
      status: "SUCCESS",
      GatewayPageURL: `${SANDBOX_URL}/gwprocess/v4/gateway.php?Q=test-session`,
    }), { status: 200 });
  });

  const result = await paymentServices.createPaymentService(
    { requestId: "request-1" },
    citizen,
  );
  assert.equal(storedAmount, "150.00");
  assert.equal(result.amount, "150.00");
  assert.equal(callbackUrl, "http://localhost:5000/api/v1/payments/success");
  assert.equal(result.paymentUrl, `${SANDBOX_URL}/gwprocess/v4/gateway.php?Q=test-session`);
});

test("wrong citizen cannot create a payment", async (context) => {
  setSandboxConfig(context);
  let paymentCreates = 0;
  replaceMethod(context, prisma.workRequest, "findUnique", async () =>
    workRequest({ citizenId: "another-citizen" }),
  );
  replaceMethod(context, prisma.payment, "create", async () => {
    paymentCreates += 1;
    return { id: "payment-1" };
  });

  await assert.rejects(
    paymentServices.createPaymentService({ requestId: "request-1" }, citizen),
    (error: unknown) => error instanceof AppError && error.statusCode === 403,
  );
  assert.equal(paymentCreates, 0);
});

test("unaccepted work requests cannot create a payment", async (context) => {
  setSandboxConfig(context);
  let paymentCreates = 0;
  replaceMethod(context, prisma.workRequest, "findUnique", async () =>
    workRequest({ status: WorkStatus.PENDING }),
  );
  replaceMethod(context, prisma.payment, "create", async () => {
    paymentCreates += 1;
    return { id: "payment-1" };
  });

  await assert.rejects(
    paymentServices.createPaymentService({ requestId: "request-1" }, citizen),
    (error: unknown) => error instanceof AppError && error.statusCode === 400,
  );
  assert.equal(paymentCreates, 0);
});

test("minimum advance is enforced before creating a payment", async (context) => {
  setSandboxConfig(context);
  let paymentCreates = 0;
  replaceMethod(context, prisma.workRequest, "findUnique", async () =>
    workRequest({
      selectedQuotation: { id: "quotation-1", proposedFee: "60.00", staffId: "staff-1" },
    }),
  );
  replaceMethod(context, prisma.payment, "findFirst", async () => null);
  const lowValueRequest = workRequest({
    selectedQuotation: { id: "quotation-1", proposedFee: "60.00", staffId: "staff-1" },
  });
  replacePaymentTransaction(context, lowValueRequest, () => {
    paymentCreates += 1;
  });

  await assert.rejects(
    paymentServices.createPaymentService({ requestId: "request-1" }, citizen),
    (error: unknown) => error instanceof AppError && error.statusCode === 400,
  );
  assert.equal(paymentCreates, 0);
});

test("a recent pending session blocks duplicate creation", async (context) => {
  setSandboxConfig(context);
  replaceMethod(context, prisma.workRequest, "findUnique", async () => workRequest());
  replaceMethod(context, prisma.payment, "findFirst", async () => ({
    id: "payment-existing",
    createdAt: new Date(),
    gatewayResponse: null,
    merchantInvoiceNumber: "NL-existing-session",
  }));

  await assert.rejects(
    paymentServices.createPaymentService({ requestId: "request-1" }, citizen),
    (error: unknown) => error instanceof AppError && error.statusCode === 409,
  );
});

test("provider validation can complete payment without an undocumented store_id field", async (context) => {
  setSandboxConfig(context);
  let transactionCommitted = false;
  replaceMethod(context, prisma.payment, "findUnique", async () => ({
    id: "payment-1",
    status: "PENDING",
    amount: "150.00",
    currency: "BDT",
    requestId: "request-1",
    gatewayResponse: null,
    request: {
      citizenId: citizen.userId,
      selectedQuotation: { id: "quotation-1", staffId: "staff-1", proposedFee: "1000.00" },
    },
    sslcommerzPayment: { tranId: "NL-test-id" },
  }));
  replaceMethod(context, prisma, "$transaction", async (callback: unknown) => {
    const txMock = {
      payment: { updateMany: async () => ({ count: 1 }), findUnique: async () => null },
      workRequest: { updateMany: async () => ({ count: 1 }) },
      sslCommerzPayment: { upsert: async () => ({}) },
      assignment: { upsert: async () => ({}) },
    };
    transactionCommitted = true;
    return (callback as (tx: typeof txMock) => Promise<unknown>)(txMock);
  });
  replaceMethod(context, globalThis, "fetch", async () => new Response(JSON.stringify({
    status: "VALID",
    tran_id: "NL-test-id",
    val_id: "validation-1",
    amount: "150.00",
    currency: "BDT",
    risk_level: "0",
  }), { status: 200 }));

  const result = await paymentServices.paymentSuccessService({
    tran_id: "NL-test-id",
    val_id: "validation-1",
  });
  assert.equal(result.redirectUrl, "http://localhost:3000/payment/success");
  assert.equal(transactionCommitted, true);
});

test("IPN rejects a missing transaction ID so the callback is not acknowledged", async () => {
  await assert.rejects(
    paymentServices.paymentIpnService({ status: "VALID" }),
    /Transaction ID is missing/,
  );
});
