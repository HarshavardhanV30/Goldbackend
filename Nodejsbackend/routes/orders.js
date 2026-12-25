const express = require("express");
const pool = require("../db");
const router = express.Router();

// =====================================================
// CASHFREE CONFIGURATION AND DATABASE
// =====================================================

const ensureCashfreeTable = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashfree_payments (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      cashfree_order_id VARCHAR(100) UNIQUE NOT NULL,
      payment_amount NUMERIC(12,2) NOT NULL,
      payment_status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
      cf_payment_id VARCHAR(100),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
  `);

  await pool.query(`
    ALTER TABLE cashfree_payments
    ADD COLUMN IF NOT EXISTS cf_payment_id VARCHAR(100);
  `);
};

// Trim Railway environment variables before using them.
const getCashfreeConfig = () => {
  const environment = String(process.env.CASHFREE_ENV || "SANDBOX")
    .trim()
    .toUpperCase();

  const appId = String(process.env.CASHFREE_APP_ID || "").trim();
  const secretKey = String(process.env.CASHFREE_SECRET_KEY || "").trim();

  const apiVersion = String(
    process.env.CASHFREE_API_VERSION || "2025-01-01"
  ).trim();

  if (!["SANDBOX", "PRODUCTION"].includes(environment)) {
    throw new Error(
      "Invalid CASHFREE_ENV. Use SANDBOX or PRODUCTION."
    );
  }

  if (!appId || !secretKey) {
    throw new Error(
      "Cashfree credentials are missing. Set CASHFREE_APP_ID and CASHFREE_SECRET_KEY on the backend service."
    );
  }

  return {
    environment,

    baseUrl:
      environment === "PRODUCTION"
        ? "https://api.cashfree.com/pg"
        : "https://sandbox.cashfree.com/pg",

    headers: {
      "Content-Type": "application/json",
      "x-client-id": appId,
      "x-client-secret": secretKey,
      "x-api-version": apiVersion
    }
  };
};

// Safely parse Cashfree responses.
const readJsonResponse = async response => {
  const raw = await response.text();

  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    return {
      message: raw.slice(0, 500)
    };
  }
};

const money = value =>
  Number(Number(value || 0).toFixed(2));

const getOrderAmounts = order => {
  const totalAmount = money(order.total_amount);
  const advancePaid = money(order.advance_paid);
  const balanceDue = money(order.balance_due);

  return {
    totalAmount,
    advancePaid,
    balanceDue
  };
};

// =====================================================
// 1. CHECKOUT
// POST /orders/checkout
// =====================================================

router.post("/checkout", async (req, res) => {
  const {
    userId,
    addressId,
    paymentMethod,
    expectedDelivery,
    advancePaidAmount
  } = req.body;

  if (!userId || !addressId || !paymentMethod) {
    return res.status(400).json({
      success: false,
      error: "Missing required checkout parameters"
    });
  }

  const method = String(paymentMethod).toLowerCase();

  if (!["upi", "cod"].includes(method)) {
    return res.status(400).json({
      success: false,
      error: "Payment method must be upi or cod"
    });
  }

  let client;

  try {
    client = await pool.connect();

    await client.query("BEGIN");

    const addressResult = await client.query(
      `SELECT *
       FROM addresses
       WHERE user_id = $1 AND id = $2`,
      [userId, addressId]
    );

    if (!addressResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        error: "Address not found"
      });
    }

    const cartResult = await client.query(
      `SELECT *
       FROM carts
       WHERE user_id = $1
       FOR UPDATE`,
      [userId]
    );

    if (!cartResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        error: "No items in cart"
      });
    }

    let subtotal = 0;
    const orderSummary = [];

    for (const item of cartResult.rows) {
      const price = Number(item.price);
      const quantity = Number(item.quantity) || 1;

      if (
        !Number.isFinite(price) ||
        price < 0 ||
        !Number.isFinite(quantity) ||
        quantity <= 0
      ) {
        throw new Error("Invalid cart item price or quantity");
      }

      subtotal += price * quantity;
      orderSummary.push(item);
    }

    subtotal = money(subtotal);

    if (subtotal <= 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        error: "Invalid order total"
      });
    }

    // Requested payment is not a verified payment.
    let advancePaid = 0;
    let balanceDue = subtotal;
    let paymentStatus = "pending";
    let initialPaymentType = "cod";
    let requestedAdvance = 0;

    if (method === "upi") {
      requestedAdvance = money(advancePaidAmount || 0);

      if (
        !Number.isFinite(requestedAdvance) ||
        requestedAdvance <= 0 ||
        requestedAdvance > subtotal
      ) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          success: false,
          error: "Enter a valid advance payment amount"
        });
      }

      if (requestedAdvance === subtotal) {
        initialPaymentType = "full";
      } else {
        const percentage = Math.round(
          (requestedAdvance / subtotal) * 100
        );

        initialPaymentType = [10, 20, 50, 75].includes(percentage)
          ? `${percentage}%`
          : "partial";
      }
    }

    const insertResult = await client.query(
      `INSERT INTO orders (
        user_id,
        address_id,
        address,
        payment_method,
        expected_delivery,
        subtotal,
        total_amount,
        order_summary,
        status,
        payment_status,
        order_date,
        advance_paid,
        balance_due,
        initial_payment_type
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        'processing', $9, NOW(), $10, $11, $12
      )
      RETURNING *`,
      [
        userId,
        addressId,
        JSON.stringify(addressResult.rows[0]),
        method,
        expectedDelivery || null,
        subtotal,
        subtotal,
        JSON.stringify(orderSummary),
        paymentStatus,
        advancePaid,
        balanceDue,
        initialPaymentType
      ]
    );

    const order = insertResult.rows[0];

    // COD cart clearing remains unchanged.
    // UPI cart is retained until successful payment.
    if (method === "cod") {
      await client.query(
        `DELETE FROM carts WHERE user_id = $1`,
        [userId]
      );
    }

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Order created successfully",
      orderId: order.id,
      totalAmount: subtotal,
      requestedAdvanceAmount: requestedAdvance,
      advancePaid: 0,
      balanceDue: subtotal,
      paymentMethod: method,
      paymentStatus: "pending",
      initialPaymentType,
      status: "processing",
      nextStep:
        method === "upi"
          ? "Call POST /orders/cashfree/create-order to start payment"
          : "Order placed successfully"
    });

  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Checkout rollback error:", rollbackError);
      }
    }

    console.error("Checkout Error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to create order",
      details: error.message
    });

  } finally {
    if (client) client.release();
  }
});

// =====================================================
// 2. CASHFREE CREATE PAYMENT SESSION
// POST /orders/cashfree/create-order
// =====================================================

router.post("/cashfree/create-order", async (req, res) => {
  try {
    const {
      orderId,
      userId,
      paymentAmount,
      customerPhone,
      customerEmail
    } = req.body;

    if (
      !orderId ||
      !userId ||
      paymentAmount === undefined ||
      !customerPhone
    ) {
      return res.status(400).json({
        success: false,
        error: "Missing required payment details"
      });
    }

    const amount = money(paymentAmount);

    if (!Number.isFinite(amount) || amount < 1) {
      return res.status(400).json({
        success: false,
        error: "Payment amount must be at least ₹1.00"
      });
    }

    await ensureCashfreeTable();

    const config = getCashfreeConfig();

    const orderResult = await pool.query(
      `SELECT *
       FROM orders
       WHERE id = $1 AND user_id = $2`,
      [orderId, userId]
    );

    if (!orderResult.rowCount) {
      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    const order = orderResult.rows[0];
    const amounts = getOrderAmounts(order);

    if (order.payment_method !== "upi") {
      return res.status(400).json({
        success: false,
        error: "Cashfree is available only for UPI orders"
      });
    }

    if (amounts.balanceDue <= 0) {
      return res.status(400).json({
        success: false,
        error: "No payment is due for this order"
      });
    }

    if (amount > amounts.balanceDue) {
      return res.status(400).json({
        success: false,
        error: "Payment amount exceeds balance due",
        totalAmount: amounts.totalAmount,
        advancePaid: amounts.advancePaid,
        balanceDue: amounts.balanceDue
      });
    }

    const cashfreeOrderId =
      `GBUYER_${orderId}_${Date.now()}`;

    const customerDetails = {
      customer_id: String(userId),
      customer_phone: String(customerPhone).trim()
    };

    if (customerEmail) {
      customerDetails.customer_email =
        String(customerEmail).trim();
    }

    const payload = {
      order_id: cashfreeOrderId,
      order_amount: amount,
      order_currency: "INR",
      customer_details: customerDetails
    };

    if (process.env.CASHFREE_RETURN_URL) {
      payload.order_meta = {
        return_url:
          `${String(process.env.CASHFREE_RETURN_URL).trim()}?order_id={order_id}`
      };
    }

    const response = await fetch(
      `${config.baseUrl}/orders`,
      {
        method: "POST",
        headers: config.headers,
        body: JSON.stringify(payload)
      }
    );

    const cashfreeData = await readJsonResponse(response);

    if (!response.ok) {
      console.error("Cashfree API Error:", cashfreeData);

      return res.status(response.status).json({
        success: false,
        error: "Cashfree order creation failed",
        details: cashfreeData,
        ...(response.status === 401 || response.status === 403
          ? {
              hint: "Cashfree rejected authentication. Check that CASHFREE_APP_ID and CASHFREE_SECRET_KEY belong to the same Cashfree environment (Sandbox or Production) and are configured on this Railway backend service."
            }
          : {})
      });
    }

    if (!cashfreeData.payment_session_id) {
      return res.status(502).json({
        success: false,
        error: "Cashfree payment session was not returned"
      });
    }

    // Save this payment attempt.
    await pool.query(
      `INSERT INTO cashfree_payments (
        order_id,
        cashfree_order_id,
        payment_amount,
        payment_status
      )
      VALUES ($1, $2, $3, 'PENDING')`,
      [orderId, cashfreeOrderId, amount]
    );

    await pool.query(
      `UPDATE orders
       SET cashfree_order_id = $1,
           updated_at = NOW()
       WHERE id = $2 AND user_id = $3`,
      [cashfreeOrderId, orderId, userId]
    );

    return res.status(201).json({
      success: true,
      message: "Cashfree payment session created",
      orderId,
      cashfreeOrderId,
      totalAmount: amounts.totalAmount,
      requestedAdvanceAmount: amount,
      advancePaid: amounts.advancePaid,
      balanceDueBeforePayment: amounts.balanceDue,
      balanceDueAfterSuccessfulPayment: money(
        amounts.balanceDue - amount
      ),
      paymentAmount: amount,
      paymentSessionId: cashfreeData.payment_session_id,
      paymentStatus: "PENDING",
      cashfreeEnvironment: config.environment,
      nextStep:
        "Complete payment and call POST /orders/cashfree/verify-payment"
    });

  } catch (error) {
    console.error("Cashfree Create Order Error:", error);

    return res.status(500).json({
      success: false,
      error: "Unable to create Cashfree payment",
      details: error.message
    });
  }
});

// =====================================================
// 3. VERIFY CASHFREE PAYMENT
// POST /orders/cashfree/verify-payment
// =====================================================

router.post("/cashfree/verify-payment", async (req, res) => {
  const {
    orderId,
    userId,
    cashfreeOrderId
  } = req.body;

  if (!orderId || !userId || !cashfreeOrderId) {
    return res.status(400).json({
      success: false,
      error: "orderId, userId and cashfreeOrderId are required"
    });
  }

  let client;

  try {
    await ensureCashfreeTable();

    const config = getCashfreeConfig();

    const orderResult = await pool.query(
      `SELECT *
       FROM orders
       WHERE id = $1 AND user_id = $2`,
      [orderId, userId]
    );

    if (!orderResult.rowCount) {
      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    const order = orderResult.rows[0];

    if (order.payment_method !== "upi") {
      return res.status(400).json({
        success: false,
        error: "This is not a UPI order"
      });
    }

    const paymentResult = await pool.query(
      `SELECT *
       FROM cashfree_payments
       WHERE order_id = $1 AND cashfree_order_id = $2`,
      [orderId, cashfreeOrderId]
    );

    if (!paymentResult.rowCount) {
      return res.status(404).json({
        success: false,
        error: "Cashfree payment record not found"
      });
    }

    const paymentRecord = paymentResult.rows[0];

    // Prevent applying the same payment twice.
    if (paymentRecord.payment_status === "SUCCESS") {
      const amounts = getOrderAmounts(order);

      return res.status(200).json({
        success: true,
        message: "Payment was already verified",
        orderId,
        cashfreeOrderId,
        paymentStatus: order.payment_status,
        totalAmount: amounts.totalAmount,
        advancePaid: amounts.advancePaid,
        balanceDue: amounts.balanceDue,
        cfPaymentId: paymentRecord.cf_payment_id
      });
    }

    // Verify the actual payment directly with Cashfree.
    const cashfreeResponse = await fetch(
      `${config.baseUrl}/orders/${encodeURIComponent(cashfreeOrderId)}/payments`,
      {
        method: "GET",
        headers: config.headers
      }
    );

    const cashfreePayments =
      await readJsonResponse(cashfreeResponse);

    if (!cashfreeResponse.ok) {
      console.error(
        "Cashfree verification error:",
        cashfreePayments
      );

      return res.status(502).json({
        success: false,
        error: "Unable to verify payment with Cashfree",
        details: cashfreePayments
      });
    }

    if (!Array.isArray(cashfreePayments)) {
      return res.status(502).json({
        success: false,
        error: "Unexpected Cashfree payment response"
      });
    }

    const successfulPayment = cashfreePayments.find(
      item =>
        String(item.payment_status).toUpperCase() === "SUCCESS"
    );

    if (!successfulPayment) {
      const latestPayment = cashfreePayments.length
        ? cashfreePayments[cashfreePayments.length - 1]
        : null;

      return res.status(202).json({
        success: false,
        message: "Cashfree payment is not successful yet",
        orderId,
        cashfreeOrderId,
        cashfreeStatus:
          latestPayment?.payment_status || "PENDING",
        paymentAmount: money(paymentRecord.payment_amount),
        paymentStatus: "pending",
        totalAmount: money(order.total_amount),
        advancePaid: money(order.advance_paid),
        balanceDue: money(order.balance_due)
      });
    }

    const verifiedAmount =
      money(successfulPayment.payment_amount);

    const expectedAmount =
      money(paymentRecord.payment_amount);

    // Never trust an amount supplied by the app.
    if (verifiedAmount !== expectedAmount) {
      return res.status(400).json({
        success: false,
        error: "Cashfree payment amount does not match the requested amount",
        expectedAmount,
        verifiedAmount
      });
    }

    const cfPaymentId = String(
      successfulPayment.cf_payment_id || ""
    );

    if (!cfPaymentId) {
      return res.status(502).json({
        success: false,
        error: "Cashfree payment reference ID is missing"
      });
    }

    // Lock and update both records in one transaction.
    client = await pool.connect();

    await client.query("BEGIN");

    const lockedPayment = await client.query(
      `SELECT *
       FROM cashfree_payments
       WHERE order_id = $1 AND cashfree_order_id = $2
       FOR UPDATE`,
      [orderId, cashfreeOrderId]
    );

    if (!lockedPayment.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        error: "Payment record not found"
      });
    }

    // Another request may have verified it while this request was running.
    if (lockedPayment.rows[0].payment_status === "SUCCESS") {
      const currentOrder = await client.query(
        `SELECT *
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId]
      );

      await client.query("COMMIT");

      const amounts = getOrderAmounts(currentOrder.rows[0]);

      return res.status(200).json({
        success: true,
        message: "Payment was already verified",
        orderId,
        cashfreeOrderId,
        paymentStatus:
          currentOrder.rows[0].payment_status,
        totalAmount: amounts.totalAmount,
        advancePaid: amounts.advancePaid,
        balanceDue: amounts.balanceDue
      });
    }

    const lockedOrderResult = await client.query(
      `SELECT *
       FROM orders
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [orderId, userId]
    );

    if (!lockedOrderResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    const lockedOrder = lockedOrderResult.rows[0];
    const oldAmounts = getOrderAmounts(lockedOrder);

    if (verifiedAmount > oldAmounts.balanceDue) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        error: "Verified payment exceeds the remaining order balance",
        totalAmount: oldAmounts.totalAmount,
        advancePaid: oldAmounts.advancePaid,
        balanceDue: oldAmounts.balanceDue,
        verifiedAmount
      });
    }

    const newAdvancePaid = money(
      oldAmounts.advancePaid + verifiedAmount
    );

    const newBalanceDue = money(
      Math.max(
        0,
        oldAmounts.totalAmount - newAdvancePaid
      )
    );

    const newPaymentStatus =
      newBalanceDue === 0
        ? "completed"
        : "partial_paid";

    await client.query(
      `UPDATE cashfree_payments
       SET payment_status = 'SUCCESS',
           cf_payment_id = $1,
           updated_at = NOW()
       WHERE order_id = $2
         AND cashfree_order_id = $3`,
      [cfPaymentId, orderId, cashfreeOrderId]
    );

    const updatedOrderResult = await client.query(
      `UPDATE orders
       SET advance_paid = $1,
           balance_due = $2,
           payment_status = $3,
           payment_reference_id = $4,
           payment_verified_at = NOW(),
           updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [
        newAdvancePaid,
        newBalanceDue,
        newPaymentStatus,
        cfPaymentId,
        orderId
      ]
    );

    // Clear cart only after confirmed payment.
    await client.query(
      `DELETE FROM carts WHERE user_id = $1`,
      [userId]
    );

    await client.query("COMMIT");

    const updatedOrder = updatedOrderResult.rows[0];

    return res.status(200).json({
      success: true,
      message: "Cashfree payment verified successfully",
      orderId,
      cashfreeOrderId,
      cfPaymentId,
      paymentStatus: "SUCCESS",
      orderPaymentStatus: newPaymentStatus,
      totalAmount: money(updatedOrder.total_amount),
      paymentAmount: verifiedAmount,
      advancePaid: money(updatedOrder.advance_paid),
      balanceDue: money(updatedOrder.balance_due),
      paymentVerifiedAt:
        updatedOrder.payment_verified_at,
      cartCleared: true
    });

  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Rollback error:", rollbackError);
      }
    }

    console.error(
      "Cashfree Verify Payment Error:",
      error
    );

    return res.status(500).json({
      success: false,
      error: "Payment verification failed",
      details: error.message
    });

  } finally {
    if (client) client.release();
  }
});

// =====================================================
// 4. GET ALL ORDERS
// GET /orders/all
// =====================================================

router.get("/all", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT *
       FROM orders
       ORDER BY order_date DESC`
    );

    return res.status(200).json(result.rows);

  } catch (error) {
    console.error("Fetching orders failed:", error);

    return res.status(500).json({
      error: "Server error"
    });
  }
});

// =====================================================
// 5. GET ORDERS BY USER
// GET /orders/list/:userId
// =====================================================

router.get("/list/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const result = await pool.query(
      `SELECT *
       FROM orders
       WHERE user_id = $1
       ORDER BY order_date DESC`,
      [userId]
    );

    const orders = result.rows.map(order => {
      const summary = order.order_summary || [];

      const items =
        typeof summary === "string"
          ? JSON.parse(summary)
          : summary;

      const address = order.address;

      return {
        orderId: order.id,
        createdAt: order.order_date || order.created_at,
        status: order.status || "processing",
        paymentStatus:
          order.payment_status || "pending",
        paymentMethod: order.payment_method,

        address:
          typeof address === "string"
            ? JSON.parse(address)
            : address,

        totalAmount: money(order.total_amount),
        advancePaid: money(order.advance_paid),
        balanceDue: money(order.balance_due),
        initialPaymentType:
          order.initial_payment_type,

        ordersummary: items.map(item => ({
          title: item.name || "Unknown Product",
          quantity: item.quantity || 1,
          purity: item.purity || null,
          price: money(item.price),
          image: item.image || null
        }))
      };
    });

    return res.status(200).json({ orders });

  } catch (error) {
    console.error("Error fetching orders:", error);

    return res.status(500).json({
      error: "Failed to fetch orders"
    });
  }
});

// =====================================================
// 6. GET PARTICULAR ORDER
// GET /orders/details/:orderId
// =====================================================

router.get("/details/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;

    const result = await pool.query(
      `SELECT *
       FROM orders
       WHERE id = $1`,
      [orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    const order = result.rows[0];
    const amounts = getOrderAmounts(order);

    return res.status(200).json({
      success: true,
      orderId: order.id,
      userId: order.user_id,
      status: order.status,
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status,
      totalAmount: amounts.totalAmount,
      advancePaid: amounts.advancePaid,
      balanceDue: amounts.balanceDue,
      initialPaymentType:
        order.initial_payment_type,
      cashfreeOrderId: order.cashfree_order_id,
      paymentReferenceId:
        order.payment_reference_id,
      paymentVerifiedAt:
        order.payment_verified_at,
      address: order.address,
      orderSummary: order.order_summary,
      orderDate: order.order_date
    });

  } catch (error) {
    console.error("Get Order Details Error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to fetch order details"
    });
  }
});

// =====================================================
// 7. UPDATE ORDER STATUS
// PUT /orders/update-status
// =====================================================

router.put("/update-status", async (req, res) => {
  const { orderId, status } = req.body;

  // Payment status must never be changed through this route.
  if (req.body.paymentStatus !== undefined) {
    return res.status(403).json({
      success: false,
      error: "Payment status can only be changed after server-side Cashfree verification"
    });
  }

  if (!orderId) {
    return res.status(400).json({
      error: "Order ID is required"
    });
  }

  try {
    const result = await pool.query(
      `UPDATE orders
       SET status = COALESCE($1, status),
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [status || null, orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        message: "Order not found"
      });
    }

    return res.status(200).json({
      message: "Order status updated successfully",
      order: result.rows[0]
    });

  } catch (error) {
    console.error("Failed to update status:", error);

    return res.status(500).json({
      message: "Failed to update order status"
    });
  }
});

// =====================================================
// 8. UPDATE PAYMENT STATUS
// PUT /orders/update-payment-status
// =====================================================

// Direct payment-status changes are disabled.
// Only Cashfree server-side verification can mark a payment successful.
router.put("/update-payment-status", async (req, res) => {
  return res.status(403).json({
    success: false,
    error: "Direct payment-status updates are disabled. Payment status is updated only by /cashfree/verify-payment after Cashfree confirms SUCCESS."
  });
});

// =====================================================
// 9. DELETE ORDER
// DELETE /orders/delete/:orderId
// =====================================================

router.delete("/delete/:orderId", async (req, res) => {
  const { orderId } = req.params;

  try {
    const result = await pool.query(
      `DELETE FROM orders
       WHERE id = $1
       RETURNING *`,
      [orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        message: "Order not found"
      });
    }

    return res.status(200).json({
      message: "Order deleted successfully",
      order: result.rows[0]
    });

  } catch (error) {
    console.error("Error deleting order:", error);

    return res.status(500).json({
      error: "Internal server error"
    });
  }
});

// =====================================================
// 10. ADD PRODUCT TO CART
// POST /orders/addcart
// =====================================================

router.post("/addcart", async (req, res) => {
  const { userId, product } = req.body;

  if (!userId || !product?.name) {
    return res.status(400).json({
      message: "Missing required fields"
    });
  }

  const price = Number(product.price);
  const quantity = Number(product.quantity || 1);

  if (
    !Number.isFinite(price) ||
    price < 0 ||
    !Number.isFinite(quantity) ||
    quantity <= 0
  ) {
    return res.status(400).json({
      message: "Invalid product price or quantity"
    });
  }

  try {
    await pool.query(
      `INSERT INTO carts (
        user_id,
        image,
        name,
        price,
        quantity,
        weight,
        purity,
        added_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
      [
        userId,
        product.image || null,
        product.name,
        price,
        quantity,
        product.weight || null,
        product.purity || null
      ]
    );

    return res.status(200).json({
      message: "Product added to cart successfully"
    });

  } catch (error) {
    console.error("Error adding to cart:", error);

    return res.status(500).json({
      message: "Internal server error"
    });
  }
});

// =====================================================
// 11. GET CART
// GET /orders/cartlist/:userId
// =====================================================

router.get("/cartlist/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const result = await pool.query(
      `SELECT *
       FROM carts
       WHERE user_id = $1`,
      [userId]
    );

    return res.status(200).json({
      cart: result.rows
    });

  } catch (error) {
    console.error("Error fetching cart:", error);

    return res.status(500).json({
      error: "Failed to fetch cart items"
    });
  }
});

// =====================================================
// 12. DELETE CART ITEM
// DELETE /orders/cartdelete/:cartId
// =====================================================

router.delete("/cartdelete/:cartId", async (req, res) => {
  const { cartId } = req.params;

  try {
    const result = await pool.query(
      `DELETE FROM carts
       WHERE id = $1
       RETURNING *`,
      [cartId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        message: "Cart item not found"
      });
    }

    return res.status(200).json({
      message: "Cart item deleted successfully"
    });

  } catch (error) {
    console.error("Error deleting cart item:", error);

    return res.status(500).json({
      message: "Internal server error"
    });
  }
});

// =====================================================
// EXPORT ROUTER
// =====================================================

module.exports = router;
