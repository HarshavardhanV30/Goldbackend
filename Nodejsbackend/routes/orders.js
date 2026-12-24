
const express = require("express");
const pool = require("../db");
const router = express.Router();

// =====================================================
// CASHFREE DATABASE TABLE
// =====================================================

const ensureCashfreeTable = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashfree_payments (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      cashfree_order_id VARCHAR(100) UNIQUE NOT NULL,
      payment_amount NUMERIC(12,2) NOT NULL,
      payment_status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
  `);
};

// =====================================================
// 1. ORDERS API
// =====================================================

// POST /orders/checkout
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
      error: "Missing required checkout parameters"
    });
  }

  const method = String(paymentMethod).toLowerCase();

  if (!["upi", "cod"].includes(method)) {
    return res.status(400).json({
      error: "Payment method must be upi or cod"
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const addressResult = await client.query(
      `SELECT * FROM addresses
       WHERE user_id = $1 AND id = $2`,
      [userId, addressId]
    );

    if (!addressResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Address not found"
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
        error: "No items in cart"
      });
    }

    let subtotal = 0;
    const orderSummary = [];

    for (const item of cartResult.rows) {
      const price = Number(item.price);
      const quantity = Number(item.quantity) || 1;

      if (!Number.isFinite(price) || price < 0 || quantity <= 0) {
        throw new Error("Invalid cart item price or quantity");
      }

      subtotal += price * quantity;
      orderSummary.push(item);
    }

    subtotal = Number(subtotal.toFixed(2));

    if (subtotal <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Invalid order total"
      });
    }

    // Never treat a customer-entered amount as a verified payment.
    let advancePaid = 0;
    let balanceDue = subtotal;
    let paymentStatus = "pending";
    let initialPaymentType = "cod";

    if (method === "upi") {
      const requestedAdvance = Number(advancePaidAmount) || 0;

      if (requestedAdvance < 0 || requestedAdvance > subtotal) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Invalid advance payment amount"
        });
      }

      // Payment is pending until Cashfree verification.
      advancePaid = 0;
      balanceDue = subtotal;
      paymentStatus = "pending";

      if (requestedAdvance === subtotal) {
        initialPaymentType = "full";
      } else if (requestedAdvance > 0) {
        const percentage = Math.round(
          (requestedAdvance / subtotal) * 100
        );

        initialPaymentType = [10, 20, 50, 75].includes(percentage)
          ? `${percentage}%`
          : "partial";
      } else {
        initialPaymentType = "partial";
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
      RETURNING id`,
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

    const orderId = insertResult.rows[0].id;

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
      message: "Order created successfully",
      orderId,
      totalAmount: subtotal,
      advancePaid,
      balanceDue,
      paymentMethod: method,
      paymentStatus,
      initialPaymentType,
      status: "processing",
      nextStep: method === "upi"
        ? "Call POST /orders/cashfree/create-order to start payment"
        : "Order placed successfully"
    });

  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Checkout Error:", error);

    return res.status(500).json({
      error: "Failed to create order"
    });

  } finally {
    client.release();
  }
});

// =====================================================
// 2. CASHFREE CREATE PAYMENT ORDER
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
        error: "Missing required payment details"
      });
    }

    if (
      !process.env.CASHFREE_APP_ID ||
      !process.env.CASHFREE_SECRET_KEY
    ) {
      return res.status(500).json({
        error: "Cashfree credentials are missing"
      });
    }

    const amount = Number(paymentAmount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        error: "Invalid payment amount"
      });
    }

    await ensureCashfreeTable();

    const orderResult = await pool.query(
      `SELECT * FROM orders
       WHERE id = $1 AND user_id = $2`,
      [orderId, userId]
    );

    if (!orderResult.rowCount) {
      return res.status(404).json({
        error: "Order not found"
      });
    }

    const order = orderResult.rows[0];

    if (order.payment_method !== "upi") {
      return res.status(400).json({
        error: "Cashfree is available only for UPI orders"
      });
    }

    if (
      order.payment_status === "completed" ||
      Number(order.balance_due) <= 0
    ) {
      return res.status(400).json({
        error: "No payment is due for this order"
      });
    }

    if (amount > Number(order.balance_due)) {
      return res.status(400).json({
        error: "Payment amount exceeds balance due"
      });
    }

    const cashfreeOrderId =
      `GBUYER_${orderId}_${Date.now()}`;

    const environment =
      (process.env.CASHFREE_ENV || "SANDBOX").toUpperCase();

    const baseUrl =
      environment === "PRODUCTION"
        ? "https://api.cashfree.com/pg"
        : "https://sandbox.cashfree.com/pg";

    const customerDetails = {
      customer_id: String(userId),
      customer_phone: String(customerPhone)
    };

    if (customerEmail) {
      customerDetails.customer_email = customerEmail;
    }

    const payload = {
      order_id: cashfreeOrderId,
      order_amount: Number(amount.toFixed(2)),
      order_currency: "INR",
      customer_details: customerDetails
    };

    if (process.env.CASHFREE_RETURN_URL) {
      payload.order_meta = {
        return_url:
          `${process.env.CASHFREE_RETURN_URL}?order_id={order_id}`
      };
    }

    const response = await fetch(`${baseUrl}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-client-id": process.env.CASHFREE_APP_ID,
        "x-client-secret": process.env.CASHFREE_SECRET_KEY,
        "x-api-version":
          process.env.CASHFREE_API_VERSION || "2025-01-01"
      },
      body: JSON.stringify(payload)
    });

    const cashfreeData = await response.json();

    if (!response.ok) {
      console.error("Cashfree API Error:", cashfreeData);

      return res.status(response.status).json({
        error: "Cashfree order creation failed",
        details: cashfreeData
      });
    }

    if (!cashfreeData.payment_session_id) {
      return res.status(502).json({
        error: "Cashfree payment session was not returned"
      });
    }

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
       WHERE id = $2`,
      [cashfreeOrderId, orderId]
    );

    return res.status(201).json({
      message: "Cashfree payment session created",
      orderId,
      cashfreeOrderId,
      paymentAmount: amount,
      paymentSessionId: cashfreeData.payment_session_id,
      paymentStatus: "PENDING",
      cashfreeEnvironment: environment
    });

  } catch (error) {
    console.error("Cashfree Create Order Error:", error);

    return res.status(500).json({
      error: "Unable to create Cashfree payment",
      details: error.message
    });
  }
});

// =====================================================
// 3. GET ALL ORDERS
// GET /orders/all
// =====================================================

router.get("/all", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM orders ORDER BY order_date DESC`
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
// 4. GET ORDERS BY USER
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

    const orders = result.rows.map(order => {
      const summary = order.order_summary || [];

      const items = typeof summary === "string"
        ? JSON.parse(summary)
        : summary;

      const address = order.address;

      return {
        orderId: order.id,
        createdAt: order.order_date || order.created_at,
        status: order.status || "processing",
        paymentStatus: order.payment_status || "pending",
        paymentMethod: order.payment_method,
        address: typeof address === "string"
          ? JSON.parse(address)
          : address,
        totalAmount: Number(order.total_amount || 0),
        advancePaid: Number(order.advance_paid || 0),
        balanceDue: Number(order.balance_due || 0),
        initialPaymentType: order.initial_payment_type,
        ordersummary: items.map(item => ({
          title: item.name || "Unknown Product",
          quantity: item.quantity || 1,
          purity: item.purity || null,
          price: Number(item.price || 0),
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
// 5. UPDATE ORDER STATUS
// PUT /orders/update-status
// =====================================================

router.put("/update-status", async (req, res) => {
  const { orderId, status, paymentStatus } = req.body;

  if (!orderId) {
    return res.status(400).json({
      error: "Order ID is required"
    });
  }

  try {
    const result = await pool.query(
      `UPDATE orders
       SET status = COALESCE($1, status),
           payment_status = COALESCE($2, payment_status),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [status || null, paymentStatus || null, orderId]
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
// 6. UPDATE PAYMENT STATUS
// PUT /orders/update-payment-status
// =====================================================

router.put("/update-payment-status", async (req, res) => {
  const { orderId, paymentStatus } = req.body;

  if (!orderId || !paymentStatus) {
    return res.status(400).json({
      error: "Order ID and paymentStatus are required"
    });
  }

  // This administrative endpoint must be protected by
  // authentication/authorization before production use.
  try {
    const result = await pool.query(
      `UPDATE orders
       SET payment_status = $1,
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [paymentStatus, orderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        message: "Order not found"
      });
    }

    return res.status(200).json({
      message: "Payment status modified successfully",
      order: result.rows[0]
    });

  } catch (error) {
    console.error("Failed to update payment status:", error);

    return res.status(500).json({
      message: "Internal server error"
    });
  }
});

// =====================================================
// 7. DELETE ORDER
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
// 8. ADD PRODUCT TO CART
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

  if (!Number.isFinite(price) || price < 0 || quantity <= 0) {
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
// 9. GET CART
// GET /orders/cartlist/:userId
// =====================================================

router.get("/cartlist/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const result = await pool.query(
      `SELECT * FROM carts WHERE user_id = $1`,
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
// 10. DELETE CART ITEM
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
