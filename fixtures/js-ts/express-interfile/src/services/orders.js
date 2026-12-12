const { OrderStore } = require('../data/order-store');

const store = new OrderStore();

function lookupOrders(customer, callback) {
  store.findByCustomer(customer, callback);
}

module.exports = { lookupOrders };
