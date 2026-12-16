import type { CodeGraph, DiffStatus, EdgeKind, GraphEdge, GraphNode, NodeKind } from './model';

/**
 * A made-up shop backend with a pending PR ("Add discount codes to checkout"),
 * used when the UI runs in a plain browser via `npm run dev`.
 */
export function sampleGraph(): CodeGraph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const pkg = (name: string) => {
    nodes.push({ id: `pkg:${name}`, kind: 'package', name });
    return name;
  };
  const cls = (p: string, name: string, kind: NodeKind = 'class', diff?: DiffStatus, annotations?: string[]) => {
    const id = `cls:${p}.${name}`;
    nodes.push({ id, kind, name, parent: `pkg:${p}`, diff, annotations, fileUrl: `sample://${p}/${name}`, offset: 0 });
    return id;
  };
  const fn = (c: string, name: string, diff?: DiffStatus, annotations?: string[]) => {
    const id = `fn:${c.slice(4)}#${name}()`;
    nodes.push({ id, kind: 'method', name, parent: c, diff, annotations, fileUrl: `sample://${c.slice(4)}`, offset: 0 });
    return id;
  };
  const edge = (kind: EdgeKind, source: string, target: string, diff?: DiffStatus, weight = 1) =>
    edges.push({
      id: `${kind}:${source}->${target}`, source, target, kind, weight, diff,
      // Made-up call sites in the caller, one per call.
      sites: kind === 'calls' ? Array.from({ length: weight }, (_, i) => ({ fileUrl: `sample://${source.slice(3).split('#')[0]}`, offset: 100 + 40 * i })) : undefined,
    });
  const call = (s: string, t: string, diff?: DiffStatus, weight = 1) => edge('calls', s, t, diff, weight);

  const api = pkg('com.shop.api');
  const checkout = pkg('com.shop.checkout');
  const pricing = pkg('com.shop.pricing');
  const order = pkg('com.shop.order');
  const payment = pkg('com.shop.payment');
  const inventory = pkg('com.shop.inventory');
  const persistence = pkg('com.shop.persistence');
  const notify = pkg('com.shop.notify');

  const checkoutCtl = cls(api, 'CheckoutController', 'class', undefined, ['RestController']);
  const ctlCheckout = fn(checkoutCtl, 'checkout', undefined, ['PostMapping']);
  const ctlApplyCode = fn(checkoutCtl, 'applyCode', 'added', ['PostMapping']);
  const orderCtl = cls(api, 'OrderController', 'class', undefined, ['RestController']);
  const ctlGetOrder = fn(orderCtl, 'getOrder', undefined, ['GetMapping']);
  const welcome = cls(api, 'WelcomeController', 'class', undefined, ['Controller']);
  fn(welcome, 'welcome', undefined, ['GetMapping']);
  const ctlList = fn(orderCtl, 'listOrders', undefined, ['GetMapping']);
  const ctlRefund = fn(orderCtl, 'refund', undefined, ['PostMapping']);

  const checkoutSvc = cls(checkout, 'CheckoutService');
  const placeOrder = fn(checkoutSvc, 'placeOrder', 'modified');
  const validateCart = fn(checkoutSvc, 'validateCart');
  const reserveStock = fn(checkoutSvc, 'reserveStock');

  const priceCalc = cls(pricing, 'PriceCalculator');
  const subtotal = fn(priceCalc, 'subtotal');
  const tax = fn(priceCalc, 'tax');
  const total = fn(priceCalc, 'total', 'modified');
  const legacyRound = fn(priceCalc, 'legacyRound', 'removed');
  const round = fn(priceCalc, 'round', 'added');
  const discountSvc = cls(pricing, 'DiscountService', 'class', 'added');
  const applyCode = fn(discountSvc, 'applyCode');
  const validateCode = fn(discountSvc, 'validateCode');
  const discountFor = fn(discountSvc, 'discountFor');
  const rule = cls(pricing, 'DiscountRule', 'interface', 'added');
  const ruleMatches = fn(rule, 'matches');
  const percentRule = cls(pricing, 'PercentOffRule', 'class', 'added');
  const percentMatches = fn(percentRule, 'matches');

  const orderSvc = cls(order, 'OrderService');
  const create = fn(orderSvc, 'create');
  const findById = fn(orderSvc, 'findById');
  const list = fn(orderSvc, 'list');
  const orderEntity = cls(order, 'Order');
  fn(orderEntity, 'getTotal');

  const gateway = cls(payment, 'PaymentGateway', 'interface');
  const charge = fn(gateway, 'charge');
  const stripe = cls(payment, 'StripeGateway');
  const stripeCharge = fn(stripe, 'charge');
  const paymentSvc = cls(payment, 'PaymentService');
  const pay = fn(paymentSvc, 'pay');
  const refund = fn(paymentSvc, 'refund');

  const inventorySvc = cls(inventory, 'InventoryService');
  const reserve = fn(inventorySvc, 'reserve');
  fn(inventorySvc, 'release');

  const orderRepo = cls(persistence, 'OrderRepository', 'interface');
  const repoSave = fn(orderRepo, 'save');
  const repoFind = fn(orderRepo, 'findById');
  const repoAll = fn(orderRepo, 'findAll');
  const jdbcRepo = cls(persistence, 'JdbcOrderRepository');
  const jdbcSave = fn(jdbcRepo, 'save');
  const jdbcFind = fn(jdbcRepo, 'findById');
  const jdbcAll = fn(jdbcRepo, 'findAll');
  const discountRepo = cls(persistence, 'DiscountRepository', 'class', 'added');
  const findByCode = fn(discountRepo, 'findByCode');

  const emailer = cls(notify, 'EmailNotifier');
  const orderPlaced = fn(emailer, 'orderPlaced');

  call(ctlCheckout, placeOrder);
  call(ctlApplyCode, applyCode, 'added');
  call(ctlGetOrder, findById);
  call(ctlList, list);
  call(ctlRefund, refund);
  call(placeOrder, validateCart);
  call(placeOrder, reserveStock);
  call(placeOrder, total, undefined, 2);
  call(placeOrder, create);
  call(placeOrder, pay);
  call(placeOrder, orderPlaced);
  call(placeOrder, discountFor, 'added');
  call(reserveStock, reserve);
  call(total, subtotal);
  call(total, tax);
  call(total, round, 'added');
  call(total, legacyRound, 'removed');
  call(subtotal, round, 'added');
  call(applyCode, validateCode, 'added');
  call(applyCode, findByCode, 'added');
  call(validateCode, findByCode, 'added');
  call(discountFor, ruleMatches, 'added');
  call(create, repoSave);
  call(findById, repoFind);
  call(list, repoAll);
  call(pay, charge);
  call(refund, charge);
  edge('overrides', stripeCharge, charge);
  edge('overrides', jdbcSave, repoSave);
  edge('overrides', jdbcFind, repoFind);
  edge('overrides', jdbcAll, repoAll);
  edge('overrides', percentMatches, ruleMatches, 'added');

  edge('implements', jdbcRepo, orderRepo);
  edge('implements', stripe, gateway);
  edge('implements', percentRule, rule, 'added');

  return { nodes, edges, generatedAt: Date.now(), comparison: { mode: 'branch', label: 'changes since main', base: '3f2a9c1e', files: 7 } };
}
