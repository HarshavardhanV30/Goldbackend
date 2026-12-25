const express = require("express");
const pool = require("../db");
const router = express.Router();

// =====================================================
// COMMON HELPERS
// =====================================================

const money = (value) => {
  const number = Number(value || 0);
  return Number.isFinite(number) ? Number(number.toFixed(2)) : 0;
};

const parseJson = (value, fallback = null) => {
  if (value == null) return fallback;
  if (typeof value !== "string") return value;

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const getAmounts = (order) => ({
  totalAmount: money(order.total_amount),
  advancePaid: money(order.advance_paid),
  balanceDue: money(order.balance_due)
});

const getCashfreeConfig = () => {
  const environment = String(
    process.env.CASHFREE_ENV || "SANDBOX"
  ).trim().toUpperCase();

  const appId = String(
    process.env.CASHFREE_APP_ID || ""
  ).trim();

  const secretKey = String(
    process.env.CASHFREE_SECRET_KEY || ""
  ).trim();

  const apiVersion = String(
    process.env.CASHFREE_API_VERSION || "2025-01-01"
  ).trim();

  if (!["SANDBOX", "PRODUCTION"].includes(environment)) {
    throw new Error("CASHFREE_ENV must be SANDBOX or PRODUCTION");
  }

  if (!appId || !secretKey) {
    throw new Error("Cashfree API credentials are missing");
  }

  return {
    environment,
    baseUrl:
      environment === "PRODUCTION"
        ? "https://api.cashfree.com/pg"
        : "https://sandbox.cashfree.com/pg",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-client-id": appId,
      "x-client-secret": secretKey,
      "x-api-version": apiVersion
    }
  };
};

const cashfreeRequest = async (url, options = {}) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const raw = await response.text();

    let data = {};

    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = { message: raw.slice(0, 500) };
    }

    if (!response.ok) {
      const error = new Error(
        data.message || `Cashfree returned HTTP ${response.status}`
      );

      error.status = response.status;
      error.details = data;

      throw error;
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
};

const ensureCashfreeTable = async (client = pool) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS cashfree_payments (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL
        REFERENCES orders(id) ON DELETE CASCADE,
      cashfree_order_id VARCHAR(100) UNIQUE NOT NULL,
      payment_amount NUMERIC(12,2) NOT NULL,
      payment_status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
      cf_payment_id VARCHAR(100),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS
    cashfree_payments_cf_payment_id_unique
    ON cashfree_payments(cf_payment_id)
    WHERE cf_payment_id IS NOT NULL
  `);
};

// =====================================================
// 1. ADD PRODUCT TO CART
// POST /order/addcart
// =====================================================

router.post("/addcart", async (req, res) => {
  const { userId, product } = req.body;

  if (!userId || !product || !product.name) {
    return res.status(400).json({
      success: false,
      message: "userId and product name are required"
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
      success: false,
      message: "Invalid price or quantity"
    });
  }

  try {
    const result = await pool.query(
      `INSERT INTO carts
       (user_id, image, name, price, quantity, weight, purity, added_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
       RETURNING *`,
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

    return res.status(201).json({
      success: true,
      message: "Product added to cart",
      cartItem: result.rows[0]
    });
  } catch (error) {
    console.error("Add cart error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to add product to cart"
    });
  }
});

// =====================================================
// 2. GET CART
// GET /order/cartlist/:userId
// =====================================================

router.get("/cartlist/:userId", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM carts
       WHERE user_id = $1
       ORDER BY added_at DESC`,
      [req.params.userId]
    );

    return res.json({
      success: true,
      cart: result.rows
    });
  } catch (error) {
    console.error("Cart list error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch cart"
    });
  }
});

// =====================================================
// 3. DELETE CART ITEM
// DELETE /order/cartdelete/:cartId
// =====================================================

router.delete("/cartdelete/:cartId", async (req, res) => {
  try {
    const result = await pool.query(
      `DELETE FROM carts
       WHERE id = $1
       RETURNING *`,
      [req.params.cartId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Cart item not found"
      });
    }

    return res.json({
      success: true,
      message: "Cart item deleted"
    });
  } catch (error) {
    console.error("Delete cart error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to delete cart item"
    });
  }
});

// =====================================================
// 4. CHECKOUT
// POST /order/checkout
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
      message: "userId, addressId and paymentMethod are required"
    });
  }

  const method = String(paymentMethod).toLowerCase();

  if (!["upi", "cod"].includes(method)) {
    return res.status(400).json({
      success: false,
      message: "paymentMethod must be upi or cod"
    });
  }

  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const addressResult = await client.query(
      `SELECT * FROM addresses
       WHERE id = $1 AND user_id = $2`,
      [addressId, userId]
    );

    if (!addressResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Delivery address not found"
      });
    }

    const cartResult = await client.query(
      `SELECT * FROM carts
       WHERE user_id = $1
       FOR UPDATE`,
      [userId]
    );

    if (!cartResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "Cart is empty"
      });
    }

    let subtotal = 0;

    for (const item of cartResult.rows) {
      const price = Number(item.price);
      const quantity = Number(item.quantity || 1);

      if (
        !Number.isFinite(price) ||
        price < 0 ||
        !Number.isFinite(quantity) ||
        quantity <= 0
      ) {
        throw new Error("Invalid cart item");
      }

      subtotal += price * quantity;
    }

    subtotal = money(subtotal);

    if (subtotal <= 0) {
      throw new Error("Invalid order total");
    }

    let initialPaymentType = "cod";

    if (method === "upi") {
      const requestedAmount = money(advancePaidAmount);

      if (requestedAmount <= 0 || requestedAmount > subtotal) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          success: false,
          message: "Enter a valid payment amount"
        });
      }

      initialPaymentType =
        requestedAmount === subtotal ? "full" : "partial";
    }

    // Never count an unverified customer-entered amount as paid.
    const advancePaid = 0;
    const balanceDue = subtotal;

    const orderResult = await client.query(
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
        $1,$2,$3,$4,$5,$6,$7,$8,
        'processing','pending',NOW(),$9,$10,$11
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
        JSON.stringify(cartResult.rows),
        advancePaid,
        balanceDue,
        initialPaymentType
      ]
    );

    // COD orders can clear the cart immediately.
    // UPI orders retain the cart until payment is verified.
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
      orderId: orderResult.rows[0].id,
      totalAmount: subtotal,
      advancePaid,
      balanceDue,
      paymentMethod: method,
      paymentStatus: "pending",
      initialPaymentType,
      nextStep:
        method === "upi"
          ? "Create Cashfree payment session"
          : "Order placed"
    });
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {}
    }

    console.error("Checkout error:", error);

    return res.status(500).json({
      success: false,
      message: "Checkout failed",
      details: error.message
    });
  } finally {
    if (client) client.release();
  }
});

// =====================================================
// 5. CASHFREE CONFIG CHECK
// GET /order/cashfree/config-check
// =====================================================

router.get("/cashfree/config-check", (req, res) => {
  try {
    const config = getCashfreeConfig();

    return res.json({
      success: true,
      environment: config.environment,
      baseUrl: config.baseUrl,
      apiVersion: config.headers["x-api-version"],
      appIdConfigured: true,
      secretConfigured: true
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// =====================================================
// 6. CREATE CASHFREE PAYMENT SESSION
// POST /order/cashfree/create-order
// =====================================================

router.post("/cashfree/create-order", async (req, res) => {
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
      message:
        "orderId, userId, paymentAmount and customerPhone are required"
    });
  }

  const amount = money(paymentAmount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid payment amount"
    });
  }

  if (!/^[6-9]\d{9}$/.test(String(customerPhone))) {
    return res.status(400).json({
      success: false,
      message: "Invalid Indian mobile number"
    });
  }

  let cashfreeOrderId = null;
  let cashfreeCreated = false;

  try {
    const config = getCashfreeConfig();

    await ensureCashfreeTable();

    const orderResult = await pool.query(
      `SELECT * FROM orders
       WHERE id = $1 AND user_id = $2`,
      [orderId, userId]
    );

    if (!orderResult.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Order not found"
      });
    }

    const order = orderResult.rows[0];
    const amounts = getAmounts(order);

    if (String(order.payment_method).toLowerCase() !== "upi") {
      return res.status(400).json({
        success: false,
        message: "This order is not a UPI order"
      });
    }

    if (amount > amounts.balanceDue || amounts.balanceDue <= 0) {
      return res.status(400).json({
        success: false,
        message: "Payment amount exceeds outstanding balance",
        ...amounts
      });
    }

    // Create a unique Cashfree order ID for this payment attempt.
    cashfreeOrderId =
      `GBUYER_${orderId}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

    const customerDetails = {
      customer_id: String(userId),
      customer_phone: String(customerPhone)
    };

    if (customerEmail) {
      customerDetails.customer_email = String(customerEmail);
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
          `${process.env.CASHFREE_RETURN_URL}?order_id={order_id}`
      };
    }

    // Call Cashfree before creating the local PENDING record.
    const data = await cashfreeRequest(
      `${config.baseUrl}/orders`,
      {
        method: "POST",
        headers: config.headers,
        body: JSON.stringify(payload)
      }
    );

    cashfreeCreated = true;

    if (!data.payment_session_id) {
      return res.status(502).json({
        success: false,
        message: "Cashfree did not return payment_session_id",
        cashfreeOrderId
      });
    }

    // Save the successful Cashfree order in our database.
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const lockedOrder = await client.query(
        `SELECT * FROM orders
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [orderId, userId]
      );

      if (!lockedOrder.rowCount) {
        throw new Error("Order not found while saving payment session");
      }

      const latestAmounts = getAmounts(lockedOrder.rows[0]);

      if (amount > latestAmounts.balanceDue) {
        throw new Error(
          "Outstanding balance changed while creating payment session"
        );
      }

      await client.query(
        `INSERT INTO cashfree_payments (
          order_id,
          cashfree_order_id,
          payment_amount,
          payment_status
        )
        VALUES ($1,$2,$3,'PENDING')`,
        [orderId, cashfreeOrderId, amount]
      );

      await client.query(
        `UPDATE orders
         SET cashfree_order_id = $1
         WHERE id = $2 AND user_id = $3`,
        [cashfreeOrderId, orderId, userId]
      );

      await client.query("COMMIT");
    } catch (dbError) {
      try {
        await client.query("ROLLBACK");
      } catch {}

      throw dbError;
    } finally {
      client.release();
    }

    return res.status(201).json({
      success: true,
      message: "Cashfree payment session created",
      orderId: Number(orderId),
      cashfreeOrderId,
      paymentAmount: amount,
      paymentSessionId: data.payment_session_id,
      paymentStatus: "PENDING",
      cashfreeEnvironment: config.environment
    });
  } catch (error) {
    console.error("Cashfree create-order error:", {
      message: error.message,
      status: error.status,
      details: error.details,
      cashfreeOrderId,
      cashfreeCreated
    });

    // Do not mark a Cashfree order as FAILED merely because a later
    // database operation failed. Cashfree may already have created it.
    return res.status(error.status || 500).json({
      success: false,
      message: cashfreeCreated
        ? "Cashfree created the order, but saving its local record failed. Check the database before retrying."
        : "Unable to create Cashfree payment session",
      cashfreeOrderId,
      details: error.details || error.message
    });
  }
});

// =====================================================
// 7. VERIFY CASHFREE PAYMENT
// POST /order/cashfree/verify-payment
// =====================================================

router.post("/cashfree/verify-payment", async (req, res) => {
  const { orderId, userId, cashfreeOrderId } = req.body;

  if (!orderId || !userId || !cashfreeOrderId) {
    return res.status(400).json({
      success: false,
      message: "orderId, userId and cashfreeOrderId are required"
    });
  }

  let client;

  try {
    const config = getCashfreeConfig();

    await ensureCashfreeTable();

    const paymentResult = await pool.query(
      `SELECT
         cp.*,
         o.user_id,
         o.payment_method
       FROM cashfree_payments cp
       INNER JOIN orders o ON o.id = cp.order_id
       WHERE cp.order_id = $1
         AND cp.cashfree_order_id = $2
         AND o.user_id = $3`,
      [orderId, cashfreeOrderId, userId]
    );

    if (!paymentResult.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Cashfree payment record not found"
      });
    }

    const payment = paymentResult.rows[0];

    if (String(payment.payment_method).toLowerCase() !== "upi") {
      return res.status(400).json({
        success: false,
        message: "This order is not a UPI order"
      });
    }

    // Idempotency: never credit the same local payment twice.
    if (payment.payment_status === "SUCCESS") {
      const current = await pool.query(
        `SELECT * FROM orders
         WHERE id = $1 AND user_id = $2`,
        [orderId, userId]
      );

      if (!current.rowCount) {
        return res.status(404).json({
          success: false,
          message: "Order not found"
        });
      }

      return res.json({
        success: true,
        message: "Payment already verified",
        orderId: Number(orderId),
        cashfreeOrderId,
        paymentStatus: "SUCCESS",
        ...getAmounts(current.rows[0])
      });
    }

    // Always verify payment directly with Cashfree.
    // Never trust a payment-success value sent by the mobile app.
    const payments = await cashfreeRequest(
      `${config.baseUrl}/orders/${encodeURIComponent(cashfreeOrderId)}/payments`,
      {
        method: "GET",
        headers: config.headers
      }
    );

    if (!Array.isArray(payments)) {
      return res.status(502).json({
        success: false,
        message: "Unexpected Cashfree payment response"
      });
    }

    const successfulPayment = payments.find(
      (item) =>
        String(item.payment_status || "").toUpperCase() === "SUCCESS"
    );

    if (!successfulPayment) {
      const latestPayment = payments[0] || {};

      return res.status(202).json({
        success: false,
        message: "Payment is not successful yet",
        paymentStatus: latestPayment.payment_status || "PENDING"
      });
    }

    const verifiedAmount = money(successfulPayment.payment_amount);
    const expectedAmount = money(payment.payment_amount);

    if (verifiedAmount !== expectedAmount) {
      return res.status(400).json({
        success: false,
        message: "Verified payment amount mismatch",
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
        message: "Cashfree payment reference is missing"
      });
    }

    client = await pool.connect();
    await client.query("BEGIN");

    // Lock the payment record to prevent concurrent duplicate credits.
    const lockedPayment = await client.query(
      `SELECT *
       FROM cashfree_payments
       WHERE order_id = $1
         AND cashfree_order_id = $2
       FOR UPDATE`,
      [orderId, cashfreeOrderId]
    );

    if (!lockedPayment.rowCount) {
      throw new Error("Cashfree payment record not found");
    }

    if (lockedPayment.rows[0].payment_status === "SUCCESS") {
      const current = await client.query(
        `SELECT * FROM orders
         WHERE id = $1 AND user_id = $2`,
        [orderId, userId]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Payment already verified",
        orderId: Number(orderId),
        cashfreeOrderId,
        paymentStatus: "SUCCESS",
        ...getAmounts(current.rows[0])
      });
    }

    // Lock the order before calculating the new balance.
    const lockedOrder = await client.query(
      `SELECT *
       FROM orders
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [orderId, userId]
    );

    if (!lockedOrder.rowCount) {
      throw new Error("Order not found");
    }

    const currentOrder = lockedOrder.rows[0];
    const amounts = getAmounts(currentOrder);

    if (verifiedAmount > amounts.balanceDue) {
      throw new Error("Payment exceeds outstanding balance");
    }

    const newAdvancePaid = money(
      amounts.advancePaid + verifiedAmount
    );

    const newBalanceDue = money(
      amounts.totalAmount - newAdvancePaid
    );

    const newPaymentStatus =
      newBalanceDue <= 0 ? "paid" : "partial_paid";

    // Store the Cashfree payment reference.
    await client.query(
      `UPDATE cashfree_payments
       SET payment_status = 'SUCCESS',
           cf_payment_id = $1,
           updated_at = NOW()
       WHERE order_id = $2
         AND cashfree_order_id = $3`,
      [cfPaymentId, orderId, cashfreeOrderId]
    );

    // Credit only the amount verified by Cashfree.
    const updatedOrder = await client.query(
      `UPDATE orders
       SET advance_paid = $1,
           balance_due = $2,
           payment_status = $3,
           payment_reference_id = $4,
           payment_verified_at = NOW()
       WHERE id = $5 AND user_id = $6
       RETURNING *`,
      [
        newAdvancePaid,
        newBalanceDue,
        newPaymentStatus,
        cfPaymentId,
        orderId,
        userId
      ]
    );

    if (!updatedOrder.rowCount) {
      throw new Error("Unable to update order payment details");
    }

    // Clear the cart only after successful payment verification.
    await client.query(
      `DELETE FROM carts WHERE user_id = $1`,
      [userId]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: "Payment verified successfully",
      orderId: Number(orderId),
      cashfreeOrderId,
      cfPaymentId,
      paymentStatus: newPaymentStatus,
      ...getAmounts(updatedOrder.rows[0])
    });
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {}
    }

    console.error("Cashfree verification error:", {
      message: error.message,
      status: error.status,
      details: error.details
    });

    return res.status(error.status || 500).json({
      success: false,
      message: "Payment verification failed",
      details: error.details || error.message
    });
  } finally {
    if (client) client.release();
  }
});

// =====================================================
// 8. GET ALL ORDERS
// GET /order/all
// =====================================================

router.get("/all", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM orders
       ORDER BY order_date DESC`
    );

    return res.json({
      success: true,
      orders: result.rows
    });
  } catch (error) {
    console.error("Get all orders error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch orders"
    });
  }
});

// =====================================================
// 9. GET USER ORDERS
// GET /order/list/:userId
// =====================================================

router.get("/list/:userId", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM orders
       WHERE user_id = $1
       ORDER BY order_date DESC`,
      [req.params.userId]
    );

    return res.json({
      success: true,
      orders: result.rows.map((order) => ({
        ...order,
        ...getAmounts(order),
        address: parseJson(order.address, order.address),
        order_summary: parseJson(order.order_summary, [])
      }))
    });
  } catch (error) {
    console.error("Get user orders error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch user orders"
    });
  }
});

// =====================================================
// 10. GET ORDER DETAILS
// GET /order/details/:orderId
// =====================================================

router.get("/details/:orderId", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM orders
       WHERE id = $1`,
      [req.params.orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Order not found"
      });
    }

    const order = result.rows[0];

    return res.json({
      success: true,
      order: {
        ...order,
        ...getAmounts(order),
        address: parseJson(order.address, order.address),
        order_summary: parseJson(order.order_summary, [])
      }
    });
  } catch (error) {
    console.error("Order details error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch order details"
    });
  }
});

// =====================================================
// 11. UPDATE ORDER STATUS
// PUT /order/update-status
// =====================================================

router.put("/update-status", async (req, res) => {
  const { orderId, status } = req.body;

  const allowedStatuses = [
    "processing",
    "confirmed",
    "shipped",
    "delivered",
    "cancelled"
  ];

  if (!orderId || !allowedStatuses.includes(status)) {
    return res.status(400).json({
      success: false,
      message: "Invalid orderId or status"
    });
  }

  try {
    const result = await pool.query(
      `UPDATE orders
       SET status = $1
       WHERE id = $2
       RETURNING *`,
      [status, orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Order not found"
      });
    }

    return res.json({
      success: true,
      message: "Order status updated",
      order: result.rows[0]
    });
  } catch (error) {
    console.error("Update status error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to update order status"
    });
  }
});

// =====================================================
// 12. DISABLE DIRECT PAYMENT STATUS UPDATE
// PUT /order/update-payment-status
// =====================================================

router.put("/update-payment-status", async (req, res) => {
  return res.status(403).json({
    success: false,
    message:
      "Payment status can only be changed after server-side Cashfree verification"
  });
});

// =====================================================
// 13. DELETE ORDER
// DELETE /order/delete/:orderId
// =====================================================

router.delete("/delete/:orderId", async (req, res) => {
  try {
    const result = await pool.query(
      `DELETE FROM orders
       WHERE id = $1
       RETURNING id`,
      [req.params.orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Order not found"
      });
    }

    return res.json({
      success: true,
      message: "Order deleted successfully"
    });
  } catch (error) {
    console.error("Delete order error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to delete order"
    });
  }
});

module.exports = router;
