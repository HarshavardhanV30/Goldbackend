
const express = require("express");
const pool = require("../db");
const crypto = require("crypto");

const router = express.Router();

// =====================================================
// CASHFREE CONFIGURATION
// =====================================================
// Set these in your BACKEND .env file.
// Never put Cashfree secret keys in your Expo application.

const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID;
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY;
const CASHFREE_ENV = (process.env.CASHFREE_ENV || "SANDBOX").toUpperCase();
const CASHFREE_API_VERSION = process.env.CASHFREE_API_VERSION || "2025-01-01";
const CASHFREE_RETURN_URL = process.env.CASHFREE_RETURN_URL || "";

const CASHFREE_BASE_URL =
  CASHFREE_ENV === "PRODUCTION"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";

const PAYMENT_TABLE = "cashfree_payments";


// =====================================================
// COMMON HELPERS
// =====================================================

const money = (value) => Number(Number(value || 0).toFixed(2));

const parseJson = (value, fallback = []) => {
  if (typeof value !== "string") return value || fallback;

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const cashfreeHeaders = () => ({
  "Content-Type": "application/json",
  "x-client-id": CASHFREE_APP_ID,
  "x-client-secret": CASHFREE_SECRET_KEY,
  "x-api-version": CASHFREE_API_VERSION,
});

const checkCashfreeConfig = () => {
  if (!CASHFREE_APP_ID || !CASHFREE_SECRET_KEY) {
    throw new Error("Cashfree credentials are missing in backend environment variables.");
  }
};

const cashfreeRequest = async (url, options = {}) => {
  checkCashfreeConfig();

  const response = await fetch(`${CASHFREE_BASE_URL}${url}`, {
    ...options,
    headers: {
      ...cashfreeHeaders(),
      ...(options.headers || {}),
    },
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    console.error("Cashfree API error:", data);
    const error = new Error(
      data.message || data.type || "Cashfree request failed"
    );
    error.statusCode = response.status;
    throw error;
  }

  return data;
};


// =====================================================
// AUTOMATICALLY CREATE CASHFREE PAYMENTS TABLE
// =====================================================

let paymentTableReady;

const ensurePaymentTable = () => {
  if (!paymentTableReady) {
    paymentTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS ${PAYMENT_TABLE} (
        id BIGSERIAL PRIMARY KEY,
        order_id BIGINT NOT NULL,
        cashfree_order_id VARCHAR(100) UNIQUE NOT NULL,
        payment_amount NUMERIC(12,2) NOT NULL,
        payment_status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_cashfree_payments_order_id
      ON ${PAYMENT_TABLE}(order_id);
    `).catch((error) => {
      paymentTableReady = null;
      throw error;
    });
  }

  return paymentTableReady;
};

// Ensure the table exists before using any route.
router.use(async (req, res, next) => {
  try {
    await ensurePaymentTable();
    next();
  } catch (error) {
    console.error("Payment table initialization failed:", error);
    res.status(500).json({
      error: "Database initialization failed",
    });
  }
});


// =====================================================
// 1. CHECKOUT API
// POST /orders/checkout
// =====================================================

router.post("/checkout", async (req, res) => {
  const {
    userId,
    addressId,
    paymentMethod,
    expectedDelivery,
    advancePaidAmount,
  } = req.body;

  if (!userId || !addressId || !paymentMethod) {
    return res.status(400).json({
      error: "userId, addressId and paymentMethod are required",
    });
  }

  const method = String(paymentMethod).toLowerCase();

  if (!["upi", "cod"].includes(method)) {
    return res.status(400).json({
      error: "Payment method must be upi or cod",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Validate address.
    const addressResult = await client.query(
      `SELECT * FROM addresses
       WHERE user_id = $1 AND id = $2`,
      [userId, addressId]
    );

    if (!addressResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Address not found",
      });
    }

    const address = addressResult.rows[0];

    // Lock cart items during checkout.
    const cartResult = await client.query(
      `SELECT * FROM carts
       WHERE user_id = $1
       FOR UPDATE`,
      [userId]
    );

    if (!cartResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Your cart is empty",
      });
    }

    let subtotal = 0;
    const orderSummary = [];

    for (const item of cartResult.rows) {
      const price = Number(item.price);
      const quantity = Number(item.quantity);

      if (
        !Number.isFinite(price) ||
        !Number.isFinite(quantity) ||
        price < 0 ||
        quantity <= 0
      ) {
        throw new Error("Invalid cart item price or quantity");
      }

      subtotal += price * quantity;
      orderSummary.push(item);
    }

    subtotal = money(subtotal);
    const totalAmount = subtotal;

    if (totalAmount <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Order total must be greater than zero",
      });
    }

    // IMPORTANT:
    // UPI payment is NOT considered paid at checkout.
    // Cashfree verification will update the payment later.

    let advancePaid = 0;
    let balanceDue = totalAmount;
    let paymentStatus = "pending";
    let initialPaymentType = "cod";

    if (method === "upi") {
      const requestedAdvance = Number(advancePaidAmount);

      if (
        !Number.isFinite(requestedAdvance) ||
        requestedAdvance <= 0 ||
        requestedAdvance > totalAmount
      ) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Enter a valid advance amount greater than zero and not exceeding the order total",
          totalAmount,
        });
      }

      // This is only the requested payment amount.
      // It is not a confirmed payment.
      advancePaid = 0;
      balanceDue = totalAmount;
      paymentStatus = "pending";

      const percentage = Math.round(
        (requestedAdvance / totalAmount) * 100
      );

      if ([10, 20, 50, 75, 100].includes(percentage)) {
        initialPaymentType =
          percentage === 100 ? "full" : `${percentage}%`;
      } else {
        initialPaymentType = "partial";
      }
    }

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
        $1, $2, $3, $4, $5, $6, $7, $8,
        'processing', $9, NOW(), $10, $11, $12
      )
      RETURNING id`,
      [
        userId,
        addressId,
        JSON.stringify(address),
        method,
        expectedDelivery || null,
        subtotal,
        totalAmount,
        JSON.stringify(orderSummary),
        paymentStatus,
        advancePaid,
        balanceDue,
        initialPaymentType,
      ]
    );

    const orderId = orderResult.rows[0].id;

    // COD: clear cart after successful order creation.
    // UPI: retain cart until Cashfree confirms payment.
    if (method === "cod") {
      await client.query(
        "DELETE FROM carts WHERE user_id = $1",
        [userId]
      );
    }

    await client.query("COMMIT");

    res.status(201).json({
      message: "Order created successfully",
      orderId,
      totalAmount,
      advancePaid,
      balanceDue,
      paymentMethod: method,
      paymentStatus,
      initialPaymentType,
      status: "processing",
      nextStep:
        method === "upi"
          ? "Call POST /orders/cashfree/create-order to start payment"
          : "Order placed with Cash on Delivery",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Checkout error:", error);

    res.status(500).json({
      error: "Unable to place order",
      details: error.message,
    });
  } finally {
    client.release();
  }
});


// =====================================================
// 2. CREATE CASHFREE PAYMENT ORDER
// POST /orders/cashfree/create-order
// =====================================================

router.post("/cashfree/create-order", async (req, res) => {
  const {
    orderId,
    userId,
    paymentAmount,
    customerPhone,
    customerEmail,
  } = req.body;

  if (!orderId || !userId || !paymentAmount || !customerPhone) {
    return res.status(400).json({
      error: "orderId, userId, paymentAmount and customerPhone are required",
    });
  }

  const amount = money(paymentAmount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      error: "Invalid payment amount",
    });
  }

  const client = await pool.connect();

  try {
    checkCashfreeConfig();

    await client.query("BEGIN");

    const orderResult = await client.query(
      `SELECT * FROM orders
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [orderId, userId]
    );

    if (!orderResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "Order not found",
      });
    }

    const order = orderResult.rows[0];

    if (String(order.payment_method).toLowerCase() !== "upi") {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Cashfree payment is only available for UPI orders",
      });
    }

    const balanceDue = money(order.balance_due);

    if (amount > balanceDue) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Payment amount cannot exceed the outstanding balance",
        balanceDue,
      });
    }

    // Generate a unique Cashfree order ID.
    const cashfreeOrderId =
      `GBUYER_${orderId}_${Date.now()}`;

    const customerDetails = {
      customer_id: String(userId),
      customer_phone: String(customerPhone),
    };

    if (customerEmail) {
      customerDetails.customer_email = String(customerEmail);
    }

    const cashfreePayload = {
      order_id: cashfreeOrderId,
      order_amount: amount,
      order_currency: "INR",
      customer_details: customerDetails,
    };

    if (CASHFREE_RETURN_URL) {
      cashfreePayload.order_meta = {
        return_url:
          `${CASHFREE_RETURN_URL}?order_id={order_id}`,
      };
    }

    // Create order with Cashfree.
    const cashfreeResponse = await cashfreeRequest("/orders", {
      method: "POST",
      body: JSON.stringify(cashfreePayload),
    });

    if (!cashfreeResponse.payment_session_id) {
      throw new Error("Cashfree did not return a payment session ID");
    }

    // Store payment mapping in PostgreSQL.
    await client.query(
      `INSERT INTO ${PAYMENT_TABLE} (
        order_id,
        cashfree_order_id,
        payment_amount,
        payment_status
      )
      VALUES ($1, $2, $3, 'PENDING')`,
      [orderId, cashfreeOrderId, amount]
    );

    await client.query("COMMIT");

    res.status(201).json({
      message: "Cashfree payment session created",
      orderId,
      cashfreeOrderId,
      paymentAmount: amount,
      paymentSessionId: cashfreeResponse.payment_session_id,
      cashfreeEnvironment: CASHFREE_ENV,
      paymentStatus: "PENDING",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Cashfree create order error:", error);

    res.status(error.statusCode || 500).json({
      error: "Unable to create Cashfree payment",
      details: error.message,
    });
  } finally {
    client.release();
  }
});


// =====================================================
// 3. VERIFY CASHFREE PAYMENT
// GET /orders/cashfree/verify/:cashfreeOrderId?userId=10
// =====================================================

router.get(
  "/cashfree/verify/:cashfreeOrderId",
  async (req, res) => {
    const { cashfreeOrderId } = req.params;
    const { userId } = req.query;

    if (!cashfreeOrderId || !userId) {
      return res.status(400).json({
        error: "cashfreeOrderId and userId are required",
      });
    }

    const client = await pool.connect();

    try {
      checkCashfreeConfig();

      // Find the internal payment record.
      const paymentResult = await client.query(
        `SELECT p.*, o.user_id, o.total_amount, o.balance_due
         FROM ${PAYMENT_TABLE} p
         JOIN orders o ON o.id = p.order_id
         WHERE p.cashfree_order_id = $1
           AND o.user_id = $2`,
        [cashfreeOrderId, userId]
      );

      if (!paymentResult.rowCount) {
        return res.status(404).json({
          error: "Payment record not found",
        });
      }

      const payment = paymentResult.rows[0];

      // Ask Cashfree for the actual order status.
      const cashfreeResponse = await cashfreeRequest(
        `/orders/${encodeURIComponent(cashfreeOrderId)}`,
        { method: "GET" }
      );

      const cashfreeStatus = String(
        cashfreeResponse.order_status || ""
      ).toUpperCase();

      if (cashfreeStatus !== "PAID") {
        return res.status(200).json({
          message: "Payment is not completed yet",
          orderId: payment.order_id,
          cashfreeOrderId,
          cashfreeStatus,
          paymentStatus: payment.payment_status,
        });
      }

      // Verify the amount returned by Cashfree.
      const paidAmount = money(cashfreeResponse.order_amount);
      const expectedAmount = money(payment.payment_amount);

      if (paidAmount !== expectedAmount) {
        return res.status(400).json({
          error: "Cashfree payment amount does not match the expected amount",
        });
      }

      await client.query("BEGIN");

      // Lock payment row to prevent duplicate payment application.
      const lockedPaymentResult = await client.query(
        `SELECT * FROM ${PAYMENT_TABLE}
         WHERE cashfree_order_id = $1
         FOR UPDATE`,
        [cashfreeOrderId]
      );

      if (!lockedPaymentResult.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: "Payment record not found",
        });
      }

      const lockedPayment = lockedPaymentResult.rows[0];

      // If already processed, do not add the payment again.
      if (lockedPayment.payment_status === "PAID") {
        const existingOrder = await client.query(
          "SELECT * FROM orders WHERE id = $1",
          [lockedPayment.order_id]
        );

        await client.query("COMMIT");

        return res.status(200).json({
          message: "Payment was already verified",
          order: existingOrder.rows[0],
          paymentStatus: "PAID",
        });
      }

      const orderResult = await client.query(
        `SELECT * FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [lockedPayment.order_id]
      );

      if (!orderResult.rowCount) {
        throw new Error("Internal order not found");
      }

      const order = orderResult.rows[0];

      const newAdvancePaid = money(
        Number(order.advance_paid || 0) + paidAmount
      );

      const totalAmount = money(order.total_amount);

      if (newAdvancePaid > totalAmount) {
        throw new Error("Payment exceeds the order total");
      }

      const newBalanceDue = money(
        totalAmount - newAdvancePaid
      );

      const newPaymentStatus =
        newBalanceDue <= 0 ? "completed" : "partial_paid";

      await client.query(
        `UPDATE orders
         SET advance_paid = $1,
             balance_due = $2,
             payment_status = $3
         WHERE id = $4`,
        [
          newAdvancePaid,
          newBalanceDue,
          newPaymentStatus,
          order.id,
        ]
      );

      await client.query(
        `UPDATE ${PAYMENT_TABLE}
         SET payment_status = 'PAID',
             updated_at = NOW()
         WHERE cashfree_order_id = $1`,
        [cashfreeOrderId]
      );

      // Clear cart only after successful verified payment.
      await client.query(
        "DELETE FROM carts WHERE user_id = $1",
        [userId]
      );

      const updatedOrder = await client.query(
        "SELECT * FROM orders WHERE id = $1",
        [order.id]
      );

      await client.query("COMMIT");

      res.status(200).json({
        message: "Payment verified successfully",
        orderId: order.id,
        cashfreeOrderId,
        paidAmount,
        advancePaid: newAdvancePaid,
        balanceDue: newBalanceDue,
        paymentStatus: newPaymentStatus,
        order: updatedOrder.rows[0],
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Cashfree verification error:", error);

      res.status(error.statusCode || 500).json({
        error: "Payment verification failed",
        details: error.message,
      });
    } finally {
      client.release();
    }
  }
);


// =====================================================
// 4. GET ALL ORDERS
// GET /orders/all
// =====================================================

router.get("/all", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM orders ORDER BY order_date DESC"
    );

    res.status(200).json(result.rows);
  } catch (error) {
    console.error("Fetching orders failed:", error);

    res.status(500).json({
      error: "Server error",
    });
  }
});


// =====================================================
// 5. GET USER ORDERS
// GET /orders/list/:userId
// =====================================================

router.get("/list/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const result = await pool.query(
      `SELECT * FROM orders
       WHERE user_id = $1
       ORDER BY order_date DESC`,
      [userId]
    );

    const orders = result.rows.map((order) => {
      const items = parseJson(order.order_summary, []);

      const formattedProducts = Array.isArray(items)
        ? items.map((item) => ({
            title: item.name || "Unknown Product",
            quantity: item.quantity || 1,
            purity: item.purity || null,
            price: money(item.price),
            image: item.image || null,
          }))
        : [];

      return {
        orderId: order.id,
        createdAt: order.order_date,
        status: order.status || "processing",
        paymentStatus: order.payment_status || "pending",
        paymentMethod: order.payment_method,
        address: parseJson(order.address, order.address),
        totalAmount: money(order.total_amount),
        advancePaid: money(order.advance_paid),
        balanceDue: money(order.balance_due),
        initialPaymentType: order.initial_payment_type,
        ordersummary: formattedProducts,
      };
    });

    res.status(200).json({ orders });
  } catch (error) {
    console.error("Error fetching orders:", error);

    res.status(500).json({
      error: "Failed to fetch orders",
    });
  }
});


// =====================================================
// 6. UPDATE ORDER STATUS
// PUT /orders/update-status
// =====================================================

router.put("/update-status", async (req, res) => {
  const { orderId, status } = req.body;

  if (!orderId || !status) {
    return res.status(400).json({
      error: "orderId and status are required",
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
        message: "Order not found",
      });
    }

    res.status(200).json({
      message: "Order status updated successfully",
      order: result.rows[0],
    });
  } catch (error) {
    console.error("Failed to update order status:", error);

    res.status(500).json({
      error: "Failed to update order status",
    });
  }
});


// =====================================================
// 7. UPDATE PAYMENT STATUS
// PUT /orders/update-payment-status
// =====================================================
// Do not allow this API to mark an order as paid.
// Successful payments must be verified through Cashfree.

router.put("/update-payment-status", async (req, res) => {
  const { orderId, paymentStatus } = req.body;

  if (!orderId || !paymentStatus) {
    return res.status(400).json({
      error: "orderId and paymentStatus are required",
    });
  }

  const allowedStatuses = ["pending", "failed", "cancelled"];

  if (!allowedStatuses.includes(String(paymentStatus).toLowerCase())) {
    return res.status(400).json({
      error: "Paid statuses can only be updated after Cashfree verification",
    });
  }

  try {
    const result = await pool.query(
      `UPDATE orders
       SET payment_status = $1
       WHERE id = $2
       RETURNING *`,
      [String(paymentStatus).toLowerCase(), orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    res.status(200).json({
      message: "Payment status updated",
      order: result.rows[0],
    });
  } catch (error) {
    console.error("Payment status update failed:", error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});


// =====================================================
// 8. DELETE ORDER
// DELETE /orders/delete/:orderId
// =====================================================

router.delete("/delete/:orderId", async (req, res) => {
  const { orderId } = req.params;

  try {
    const result = await pool.query(
      "DELETE FROM orders WHERE id = $1 RETURNING *",
      [orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    res.status(200).json({
      message: "Order deleted successfully",
      order: result.rows[0],
    });
  } catch (error) {
    console.error("Delete order error:", error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});


// =====================================================
// 9. ADD CART ITEM
// POST /orders/addcart
// =====================================================

router.post("/addcart", async (req, res) => {
  const { userId, product } = req.body;

  if (!userId || !product?.name) {
    return res.status(400).json({
      error: "userId and product name are required",
    });
  }

  const price = Number(product.price);
  const quantity = Number(product.quantity || 1);

  if (
    !Number.isFinite(price) ||
    price < 0 ||
    !Number.isInteger(quantity) ||
    quantity <= 0
  ) {
    return res.status(400).json({
      error: "Invalid product price or quantity",
    });
  }

  try {
    const result = await pool.query(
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
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      RETURNING *`,
      [
        userId,
        product.image || null,
        product.name,
        price,
        quantity,
        product.weight || null,
        product.purity || null,
      ]
    );

    res.status(201).json({
      message: "Product added to cart successfully",
      cart: result.rows[0],
    });
  } catch (error) {
    console.error("Add to cart error:", error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});


// =====================================================
// 10. GET CART ITEMS
// GET /orders/cartlist/:userId
// =====================================================

router.get("/cartlist/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const result = await pool.query(
      "SELECT * FROM carts WHERE user_id = $1 ORDER BY added_at DESC",
      [userId]
    );

    res.status(200).json({
      cart: result.rows,
    });
  } catch (error) {
    console.error("Get cart error:", error);

    res.status(500).json({
      error: "Failed to fetch cart items",
    });
  }
});


// =====================================================
// 11. DELETE CART ITEM
// DELETE /orders/cartdelete/:cartId
// =====================================================

router.delete("/cartdelete/:cartId", async (req, res) => {
  const { cartId } = req.params;

  try {
    const result = await pool.query(
      "DELETE FROM carts WHERE id = $1 RETURNING *",
      [cartId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: "Cart item not found",
      });
    }

    res.status(200).json({
      message: "Cart item deleted successfully",
    });
  } catch (error) {
    console.error("Delete cart error:", error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});


// =====================================================
// EXPORT ROUTER
// =====================================================

module.exports = router;
