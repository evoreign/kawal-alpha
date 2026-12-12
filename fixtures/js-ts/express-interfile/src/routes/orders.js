const express = require('express');
const { OrderStore } = require('../data/order-store');
const { lookupOrders } = require('../services/orders');

const router = express.Router();
const store = new OrderStore();

router.get('/orders', (req, res) => {
  store.findByCustomer(req.query.customer, (rows) => res.json(rows));
});

router.get('/orders/recent', (req, res) => {
  store.findByCustomer(Number(req.query.customer), (rows) => res.json(rows));
});

router.get('/orders/by-service', (req, res) => {
  lookupOrders(req.query.customer, (rows) => res.json(rows));
});

module.exports = router;
