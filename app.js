'use strict';
/* ============================================================
   نظام إدارة مركز صيانة وبيع لابتوب — كود أصلي لمحمد فوزي
   طبقة منطق نقية (تعمل في المتصفح وNode للاختبار) + واجهة عربية
   ============================================================ */

/* ---------- أدوات عامة ---------- */
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const nowISO = () => new Date().toISOString();
const todayStr = () => new Date().toISOString().slice(0, 10);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* ---------- الحالة ---------- */
function emptyState() {
  return {
    version: 1,
    settings: {
      shopName: '', branch: '', phone: '', address: '', currency: 'ج.م',
      taxPercent: 0, warrantyText: 'الضمان ضد عيوب الصناعة فقط، ولا يشمل الكسر أو السوائل.',
      invoiceFooter: 'شكرًا لتعاملكم معنا', printSize: 'a4',
      prefixes: { invoice: 'INV', purchaseOrder: 'PO', salesOrder: 'SO', ticket: 'R' },
      discountLimits: { manager: 100, accountant: 20, seller: 10, technician: 0 }
    },
    counters: { invoice: 0, purchaseOrder: 0, salesOrder: 0, ticket: 0 },
    users: [], products: [], lots: [], suppliers: [], customers: [],
    purchaseOrders: [], salesOrders: [], invoices: [], tickets: [],
    expenses: [], shifts: [], cashMoves: [], supplierLedger: [], customerPayments: [],
    heldInvoices: [], activity: []
  };
}

const ROLES = { manager: 'مدير', seller: 'بائع', technician: 'فني صيانة', accountant: 'محاسب' };
const PERMISSIONS = {
  manager: ['*'],
  seller: ['dashboard','pos','salesOrders','invoices.view','customers','inventory.view','tickets.view','tickets.create'],
  technician: ['dashboard','tickets','inventory.view','customers.view'],
  accountant: ['dashboard','invoices','customers','suppliers','purchaseOrders','expenses','reports','activity.view','inventory.view']
};
const PERMISSION_LABELS = [
  ['dashboard', 'لوحة التحكم'], ['pos', 'نقطة البيع'], ['salesOrders', 'أوامر البيع'],
  ['purchaseOrders', 'أوامر الشراء والموردون'], ['suppliers', 'المحلات الموردة'],
  ['tickets', 'الصيانة'], ['inventory.view', 'عرض المخزون'], ['invoices.view', 'عرض الفواتير'],
  ['customers', 'العملاء'], ['expenses', 'المصروفات والخزنة'], ['reports', 'التقارير'],
  ['employees', 'الموظفون والصلاحيات'], ['activity.view', 'سجل النشاط'],
  ['trash', 'سلة المحذوفات'], ['settings', 'الإعدادات والنسخ']
];
function can(user, perm) {
  if (!user || !user.active) return false;
  if (user.role === 'manager') return true;
  const list = Array.isArray(user.permissions) ? user.permissions : (PERMISSIONS[user.role] || []);
  return list.includes('*') || list.includes(perm) || list.some((p) => perm.startsWith(p + '.'));
}
function requirePerm(user, perm) {
  if (!can(user, perm)) throw new Error('ليس لديك صلاحية لهذا الإجراء');
}

function logActivity(state, user, section, action, details) {
  state.activity.push({
    id: uid(), at: nowISO(), userId: user ? user.id : null,
    userName: user ? user.name : 'النظام', section, action, details: details || ''
  });
}

/* ترقيم تسلسلي لا يُعاد أبدًا حتى بعد الإلغاء أو الحذف */
function nextNumber(state, kind) {
  state.counters[kind] = (state.counters[kind] || 0) + 1;
  const prefix = state.settings.prefixes[kind] || '';
  return prefix + '-' + String(state.counters[kind]).padStart(4, '0');
}

/* ---------- المخزون والدفعات ---------- */
function productById(state, id) { return state.products.find((p) => p.id === id); }
function supplierById(state, id) { return state.suppliers.find((s) => s.id === id); }
function customerById(state, id) { return state.customers.find((c) => c.id === id); }
function lotsOf(state, productId) {
  return state.lots.filter((l) => l.productId === productId && l.qtyRemaining > 0)
    .sort((a, b) => a.receivedAt < b.receivedAt ? -1 : 1);
}
function stockQty(state, productId) {
  return state.lots.filter((l) => l.productId === productId)
    .reduce((s, l) => s + l.qtyRemaining, 0);
}
function reservedQty(state, productId) {
  return state.lots.filter((l) => l.productId === productId)
    .reduce((s, l) => s + (l.reserved || 0), 0);
}
function availableQty(state, productId) { return stockQty(state, productId) - reservedQty(state, productId); }

/* تخصيص كمية من دفعات الموردين: دفعة محددة أو FIFO */
function planAllocation(state, productId, qty, lotId, forReservation) {
  const product = productById(state, productId);
  if (!product) throw new Error('صنف غير موجود');
  if (product.type === 'service') return [];
  let lots = lotsOf(state, productId);
  if (lotId) {
    lots = lots.filter((l) => l.id === lotId);
    if (!lots.length) throw new Error('دفعة المورد المحددة غير متاحة لـ ' + product.name);
  }
  const plan = [];
  let need = qty;
  for (const lot of lots) {
    if (need <= 0) break;
    const free = forReservation ? lot.qtyRemaining - (lot.reserved || 0) : lot.qtyRemaining;
    if (free <= 0) continue;
    const take = Math.min(free, need);
    plan.push({ lotId: lot.id, supplierId: lot.supplierId, qty: take, unitCost: lot.unitCost, agreement: lot.agreement });
    need -= take;
  }
  if (need > 0) throw new Error('الكمية المتاحة من «' + product.name + '» لا تكفي (المتاح ' + (qty - need) + ' من ' + qty + ')');
  return plan;
}
function applyAllocation(state, allocations, direction) {
  // direction: -1 خصم عند البيع، +1 إعادة عند المرتجع
  for (const a of allocations || []) {
    const lot = state.lots.find((l) => l.id === a.lotId);
    if (!lot) continue;
    lot.qtyRemaining += direction * a.qty;
    if (direction < 0) lot.soldQty = (lot.soldQty || 0) + a.qty;
    else lot.returnedQty = (lot.returnedQty || 0) + a.qty;
  }
}

/* ---------- حسابات الموردين والعملاء ---------- */
function supplierOwed(state, supplierId) {
  return r2(state.supplierLedger.filter((e) => e.supplierId === supplierId)
    .reduce((s, e) => s + e.amount, 0));
}
function addSupplierLedger(state, supplierId, type, amount, ref, note) {
  if (!supplierId || !amount) return;
  state.supplierLedger.push({ id: uid(), at: nowISO(), supplierId, type, amount: r2(amount), ref: ref || '', note: note || '' });
}
function customerBalance(state, customerId) {
  const inv = state.invoices.filter((i) => i.customerId === customerId && i.status !== 'cancelled')
    .reduce((s, i) => s + (i.balance || 0), 0);
  const paid = state.customerPayments.filter((p) => p.customerId === customerId)
    .reduce((s, p) => s + p.amount, 0);
  return r2(inv - paid);
}
function supplierStatement(state, supplierId) {
  const byProduct = {};
  for (const lot of state.lots.filter((l) => l.supplierId === supplierId)) {
    const p = productById(state, lot.productId);
    const key = lot.productId;
    byProduct[key] = byProduct[key] || { productId: key, name: p ? p.name : 'صنف محذوف', purchased: 0, sold: 0, returned: 0, remaining: 0 };
    byProduct[key].purchased += lot.qtyInitial;
    byProduct[key].sold += lot.soldQty || 0;
    byProduct[key].returned += lot.returnedQty || 0;
    byProduct[key].remaining += lot.qtyRemaining;
  }
  const ledger = state.supplierLedger.filter((e) => e.supplierId === supplierId);
  const due = ledger.filter((e) => e.amount > 0).reduce((s, e) => s + e.amount, 0);
  const paid = -ledger.filter((e) => e.amount < 0).reduce((s, e) => s + e.amount, 0);
  return { items: Object.values(byProduct), ledger, totalDue: r2(due), totalPaid: r2(paid), balance: r2(due - paid) };
}

/* ---------- حسابات فاتورة ---------- */
function invoiceTotals(lines, discount, discountType, taxPercent) {
  const subtotal = r2(lines.reduce((s, l) => s + l.qty * l.price, 0));
  let discountAmount = discountType === 'percent' ? r2(subtotal * (Number(discount) || 0) / 100) : r2(discount);
  discountAmount = Math.min(Math.max(discountAmount, 0), subtotal);
  const afterDiscount = r2(subtotal - discountAmount);
  const tax = r2(afterDiscount * (Number(taxPercent) || 0) / 100);
  const total = r2(afterDiscount + tax);
  return { subtotal, discountAmount, tax, total };
}
function checkDiscountLimit(state, user, subtotal, discountAmount) {
  const limit = state.settings.discountLimits[user.role];
  const pct = subtotal > 0 ? (discountAmount / subtotal) * 100 : 0;
  if (limit != null && pct > limit) throw new Error('الخصم ' + pct.toFixed(1) + '% يتجاوز حد صلاحيتك (' + limit + '%)');
}

/* ---------- إنشاء فاتورة بيع (نقطة بيع / أمر بيع / صيانة) ---------- */
function createInvoice(state, user, input) {
  requirePerm(user, 'pos');
  if (!input.lines || !input.lines.length) throw new Error('الفاتورة بلا بنود');
  // خطط التخصيص أولًا قبل أي تغيير حتى لا يحدث خصم جزئي عند الخطأ
  const prepared = input.lines.map((l) => {
    const product = productById(state, l.productId);
    if (!product) throw new Error('صنف غير موجود في الفاتورة');
    const qty = Number(l.qty);
    if (!(qty > 0)) throw new Error('كمية غير صحيحة لـ ' + product.name);
    const allocations = l.allocations && l.allocations.length
      ? l.allocations
      : planAllocation(state, l.productId, qty, l.lotId, false);
    const cost = allocations.length
      ? r2(allocations.reduce((s, a) => s + a.qty * a.unitCost, 0) / qty)
      : (product.costPrice || 0);
    return { productId: product.id, name: product.name, type: product.type, qty,
      price: r2(l.price != null ? l.price : product.salePrice), cost, allocations, returnedQty: 0 };
  });
  const totals = invoiceTotals(prepared, input.discount, input.discountType, input.taxPercent != null ? input.taxPercent : state.settings.taxPercent);
  checkDiscountLimit(state, user, totals.subtotal, totals.discountAmount);
  const paid = r2(input.paid || 0);
  const invoice = {
    id: uid(), number: nextNumber(state, 'invoice'), date: input.date || todayStr(), at: nowISO(),
    customerId: input.customerId || null, customerName: input.customerName || 'عميل نقدي',
    customerPhone: input.customerPhone || '', lines: prepared,
    subtotal: totals.subtotal, discount: totals.discountAmount, tax: totals.tax, total: totals.total,
    paid: Math.min(paid, totals.total), balance: r2(Math.max(0, totals.total - paid)), change: paid > totals.total ? r2(paid - totals.total) : 0,
    paymentMethod: input.paymentMethod || 'cash', sellerId: user.id, sellerName: user.name,
    status: 'active', source: input.source || 'pos', sourceRef: input.sourceRef || '', note: input.note || ''
  };
  // خصم المخزون ودفعات الموردين + مستحق الأمانة عند البيع
  for (const line of prepared) {
    applyAllocation(state, line.allocations, -1);
    for (const a of line.allocations) {
      if (a.agreement === 'consignment' && a.supplierId) {
        addSupplierLedger(state, a.supplierId, 'consignment-sale', a.qty * a.unitCost, invoice.number,
          'بيع أمانة: ' + line.name + ' × ' + a.qty);
      }
    }
  }
  state.invoices.push(invoice);
  if (invoice.paid > 0) addCashMove(state, user, 'in', invoice.paid, 'فاتورة ' + invoice.number, invoice.paymentMethod);
  logActivity(state, user, 'المبيعات', 'إنشاء فاتورة', invoice.number + ' بمبلغ ' + invoice.total);
  return invoice;
}

/* مرتجع بيع جزئي/كلي: يعيد الكمية لنفس دفعة المورد ويعكس الأمانة */
function returnInvoice(state, user, invoiceId, returns, reason) {
  requirePerm(user, 'invoices.return');
  const invoice = state.invoices.find((i) => i.id === invoiceId);
  if (!invoice) throw new Error('فاتورة غير موجودة');
  if (invoice.status === 'cancelled') throw new Error('الفاتورة ملغاة أصلًا');
  let refundTotal = 0;
  const prepared = returns.map((r) => {
    const line = invoice.lines[r.lineIndex];
    if (!line) throw new Error('بند غير موجود');
    const qty = Number(r.qty);
    const remaining = line.qty - (line.returnedQty || 0);
    if (!(qty > 0) || qty > remaining) throw new Error('كمية مرتجع غير صحيحة لـ ' + line.name);
    // إعادة تناسبية على تخصيصات المورد الأصلية
    let need = qty; const allocs = [];
    for (const a of line.allocations || []) {
      if (need <= 0) break;
      const take = Math.min(a.qty - (a.returnedQty || 0), need);
      if (take <= 0) continue;
      a.returnedQty = (a.returnedQty || 0) + take;
      allocs.push({ lotId: a.lotId, supplierId: a.supplierId, qty: take, unitCost: a.unitCost, agreement: a.agreement });
      need -= take;
    }
    refundTotal += qty * line.price;
    return { line, qty, allocs };
  });
  for (const p of prepared) {
    p.line.returnedQty = (p.line.returnedQty || 0) + p.qty;
    applyAllocation(state, p.allocs, +1);
    for (const a of p.allocs) {
      if (a.agreement === 'consignment' && a.supplierId) {
        addSupplierLedger(state, a.supplierId, 'consignment-return', -(a.qty * a.unitCost), invoice.number,
          'مرتجع أمانة: ' + p.line.name + ' × ' + a.qty);
      }
    }
  }
  refundTotal = r2(refundTotal);
  invoice.returnedAmount = r2((invoice.returnedAmount || 0) + refundTotal);
  invoice.balance = r2(Math.max(0, invoice.balance - refundTotal));
  const allReturned = invoice.lines.every((l) => (l.returnedQty || 0) >= l.qty);
  invoice.status = allReturned ? 'returned' : 'partial-return';
  if (refundTotal > 0) addCashMove(state, user, 'out', Math.min(refundTotal, invoice.paid), 'مرتجع فاتورة ' + invoice.number, 'cash');
  logActivity(state, user, 'المبيعات', 'مرتجع فاتورة', invoice.number + ' بمبلغ ' + refundTotal + (reason ? ' — ' + reason : ''));
  return invoice;
}
function cancelInvoice(state, user, invoiceId, reason) {
  requirePerm(user, 'invoices.cancel');
  const invoice = state.invoices.find((i) => i.id === invoiceId);
  if (!invoice) throw new Error('فاتورة غير موجودة');
  if (invoice.status === 'cancelled') throw new Error('الفاتورة ملغاة أصلًا');
  const returns = invoice.lines.map((l, i) => ({ lineIndex: i, qty: l.qty - (l.returnedQty || 0) })).filter((r) => r.qty > 0);
  if (returns.length) returnInvoice(state, user, invoiceId, returns, reason);
  invoice.status = 'cancelled'; invoice.balance = 0;
  logActivity(state, user, 'المبيعات', 'إلغاء فاتورة', invoice.number + (reason ? ' — ' + reason : ''));
  return invoice;
}

/* ---------- أوامر الشراء ---------- */
function createPurchaseOrder(state, user, input) {
  requirePerm(user, 'purchaseOrders');
  if (!input.supplierId) throw new Error('اختر المورد');
  if (!input.lines || !input.lines.length) throw new Error('أمر الشراء بلا بنود');
  const lines = input.lines.map((l) => {
    const product = productById(state, l.productId);
    if (!product) throw new Error('صنف غير موجود في أمر الشراء');
    if (!(Number(l.qty) > 0)) throw new Error('كمية غير صحيحة لـ ' + product.name);
    return { productId: product.id, name: product.name, qtyOrdered: Number(l.qty), qtyReceived: 0, unitCost: r2(l.unitCost) };
  });
  const po = {
    id: uid(), number: nextNumber(state, 'purchaseOrder'), date: todayStr(), at: nowISO(),
    supplierId: input.supplierId, agreement: input.agreement || 'direct',
    status: input.status === 'draft' ? 'draft' : 'sent', lines,
    discount: r2(input.discount || 0), paid: 0, expectedDate: input.expectedDate || '', note: input.note || '',
    createdBy: user.name
  };
  po.total = r2(lines.reduce((s, l) => s + l.qtyOrdered * l.unitCost, 0) - po.discount);
  state.purchaseOrders.push(po);
  logActivity(state, user, 'المشتريات', 'إنشاء أمر شراء', po.number);
  return po;
}
/* استلام جزئي/كلي: يزيد المخزون بدفعات مرتبطة بالمورد */
function receivePurchaseOrder(state, user, poId, receipts, paidNow) {
  requirePerm(user, 'purchaseOrders.receive');
  const po = state.purchaseOrders.find((p) => p.id === poId);
  if (!po) throw new Error('أمر شراء غير موجود');
  if (po.status === 'cancelled') throw new Error('أمر الشراء ملغي');
  let receivedValue = 0;
  const prepared = receipts.filter((r) => Number(r.qty) > 0).map((r) => {
    const line = po.lines[r.lineIndex];
    if (!line) throw new Error('بند غير موجود في أمر الشراء');
    const qty = Number(r.qty);
    if (line.qtyReceived + qty > line.qtyOrdered) throw new Error('الاستلام يتجاوز المطلوب لـ ' + line.name);
    receivedValue += qty * line.unitCost;
    return { line, qty };
  });
  if (!prepared.length) throw new Error('لا كميات للاستلام');
  for (const p of prepared) {
    p.line.qtyReceived += p.qty;
    state.lots.push({
      id: uid(), productId: p.line.productId, supplierId: po.supplierId, poId: po.id, poNumber: po.number,
      qtyInitial: p.qty, qtyRemaining: p.qty, reserved: 0, soldQty: 0, returnedQty: 0,
      unitCost: p.line.unitCost, agreement: po.agreement, receivedAt: nowISO()
    });
    const product = productById(state, p.line.productId);
    if (product) product.costPrice = p.line.unitCost;
  }
  if (po.agreement === 'direct') {
    addSupplierLedger(state, po.supplierId, 'purchase', receivedValue, po.number, 'استلام أمر شراء ' + po.number);
  }
  if (paidNow > 0) {
    po.paid = r2(po.paid + paidNow);
    addSupplierLedger(state, po.supplierId, 'payment', -paidNow, po.number, 'دفعة أمر شراء ' + po.number);
    addCashMove(state, user, 'out', paidNow, 'دفعة مورد ' + po.number, 'cash');
  }
  const allReceived = po.lines.every((l) => l.qtyReceived >= l.qtyOrdered);
  const anyReceived = po.lines.some((l) => l.qtyReceived > 0);
  po.status = allReceived ? 'received' : (anyReceived ? 'partial' : po.status);
  logActivity(state, user, 'المشتريات', 'استلام أمر شراء', po.number + ' بقيمة ' + r2(receivedValue));
  return po;
}
function cancelPurchaseOrder(state, user, poId) {
  requirePerm(user, 'purchaseOrders');
  const po = state.purchaseOrders.find((p) => p.id === poId);
  if (!po) throw new Error('أمر شراء غير موجود');
  if (po.lines.some((l) => l.qtyReceived > 0)) throw new Error('لا يمكن إلغاء أمر شراء تم استلام جزء منه؛ استخدم مرتجع شراء');
  po.status = 'cancelled';
  logActivity(state, user, 'المشتريات', 'إلغاء أمر شراء', po.number);
  return po;
}
/* مرتجع شراء للمورد من دفعة محددة */
function purchaseReturn(state, user, lotId, qty, reason) {
  requirePerm(user, 'purchaseOrders.return');
  const lot = state.lots.find((l) => l.id === lotId);
  if (!lot) throw new Error('دفعة غير موجودة');
  if (!(qty > 0) || qty > lot.qtyRemaining - (lot.reserved || 0)) throw new Error('كمية مرتجع الشراء تتجاوز المتاح من الدفعة');
  lot.qtyRemaining -= qty; lot.purchaseReturnedQty = (lot.purchaseReturnedQty || 0) + qty;
  if (lot.agreement === 'direct' && lot.supplierId) {
    addSupplierLedger(state, lot.supplierId, 'purchase-return', -(qty * lot.unitCost), lot.poNumber || '', 'مرتجع شراء' + (reason ? ' — ' + reason : ''));
  }
  logActivity(state, user, 'المشتريات', 'مرتجع شراء', 'كمية ' + qty + (reason ? ' — ' + reason : ''));
  return lot;
}

/* ---------- أوامر البيع ---------- */
function createSalesOrder(state, user, input) {
  requirePerm(user, 'salesOrders');
  if (!input.lines || !input.lines.length) throw new Error('أمر البيع بلا بنود');
  const lines = input.lines.map((l) => {
    const product = productById(state, l.productId);
    if (!product) throw new Error('صنف غير موجود في أمر البيع');
    if (!(Number(l.qty) > 0)) throw new Error('كمية غير صحيحة لـ ' + product.name);
    return { productId: product.id, name: product.name, qty: Number(l.qty), deliveredQty: 0,
      price: r2(l.price != null ? l.price : product.salePrice), lotId: l.lotId || null, allocations: [] };
  });
  const so = {
    id: uid(), number: nextNumber(state, 'salesOrder'), date: todayStr(), at: nowISO(),
    customerId: input.customerId || null, customerName: input.customerName || 'عميل نقدي',
    customerPhone: input.customerPhone || '', lines, status: 'draft',
    deposit: r2(input.deposit || 0), deliveryDate: input.deliveryDate || '', note: input.note || '',
    invoiceId: null, createdBy: user.name
  };
  so.total = r2(lines.reduce((s, l) => s + l.qty * l.price, 0));
  state.salesOrders.push(so);
  logActivity(state, user, 'المبيعات', 'إنشاء أمر بيع', so.number);
  return so;
}
/* تأكيد/حجز: يقلل المتاح دون خصم فعلي من دفعة المورد */
function confirmSalesOrder(state, user, soId) {
  requirePerm(user, 'salesOrders');
  const so = state.salesOrders.find((s) => s.id === soId);
  if (!so) throw new Error('أمر بيع غير موجود');
  if (so.status !== 'draft') throw new Error('أمر البيع ليس مسودة');
  const plans = so.lines.map((l) => planAllocation(state, l.productId, l.qty, l.lotId, true));
  so.lines.forEach((l, i) => {
    l.allocations = plans[i];
    for (const a of plans[i]) {
      const lot = state.lots.find((x) => x.id === a.lotId);
      if (lot) lot.reserved = (lot.reserved || 0) + a.qty;
    }
  });
  so.status = 'reserved';
  logActivity(state, user, 'المبيعات', 'حجز أمر بيع', so.number);
  return so;
}
function releaseReservation(state, so) {
  for (const l of so.lines) {
    for (const a of l.allocations || []) {
      const lot = state.lots.find((x) => x.id === a.lotId);
      if (lot) lot.reserved = Math.max(0, (lot.reserved || 0) - a.qty);
    }
  }
}
function cancelSalesOrder(state, user, soId) {
  requirePerm(user, 'salesOrders');
  const so = state.salesOrders.find((s) => s.id === soId);
  if (!so) throw new Error('أمر بيع غير موجود');
  if (so.status === 'invoiced') throw new Error('أمر البيع مفوتر؛ استخدم مرتجع الفاتورة');
  if (so.status === 'reserved') releaseReservation(state, so);
  so.status = 'cancelled';
  logActivity(state, user, 'المبيعات', 'إلغاء أمر بيع', so.number);
  return so;
}
/* تسليم/فوترة أمر البيع: خصم تلقائي من المخزون ومن دفعة المورد */
function deliverSalesOrder(state, user, soId, payment) {
  requirePerm(user, 'salesOrders.deliver');
  const so = state.salesOrders.find((s) => s.id === soId);
  if (!so) throw new Error('أمر بيع غير موجود');
  if (so.status === 'draft') confirmSalesOrder(state, user, soId);
  if (so.status !== 'reserved') throw new Error('أمر البيع غير قابل للتسليم في حالته الحالية');
  releaseReservation(state, so);
  let invoice;
  try {
    invoice = createInvoice(state, user, {
    customerId: so.customerId, customerName: so.customerName, customerPhone: so.customerPhone,
    lines: so.lines.map((l) => ({ productId: l.productId, qty: l.qty, price: l.price, allocations: l.allocations })),
    discount: (payment && payment.discount) || 0, paid: (payment && payment.paid != null ? payment.paid : so.deposit),
    paymentMethod: (payment && payment.paymentMethod) || 'cash',
    source: 'salesOrder', sourceRef: so.number
    });
  } catch (err) {
    for (const l of so.lines) for (const a of l.allocations || []) {
      const lot = state.lots.find((x) => x.id === a.lotId);
      if (lot) lot.reserved = (lot.reserved || 0) + a.qty;
    }
    throw err;
  }
  so.lines.forEach((l) => { l.deliveredQty = l.qty; });
  so.status = 'invoiced'; so.invoiceId = invoice.id; so.invoiceNumber = invoice.number;
  logActivity(state, user, 'المبيعات', 'تسليم أمر بيع', so.number + ' ← فاتورة ' + invoice.number);
  return invoice;
}

/* ---------- خزنة ومصروفات ---------- */
function addCashMove(state, user, direction, amount, label, method) {
  state.cashMoves.push({ id: uid(), at: nowISO(), date: todayStr(), direction, amount: r2(amount),
    label: label || '', method: method || 'cash', userName: user ? user.name : '' });
}
function cashBalance(state) {
  return r2(state.cashMoves.filter((m) => m.method === 'cash')
    .reduce((s, m) => s + (m.direction === 'in' ? m.amount : -m.amount), 0));
}

/* ---------- تقارير ---------- */
function salesReport(state, from, to) {
  const invs = state.invoices.filter((i) => i.status !== 'cancelled' && i.date >= from && i.date <= to);
  const total = invs.reduce((s, i) => s + i.total - (i.returnedAmount || 0), 0);
  const cost = invs.reduce((s, i) => s + i.lines.reduce((x, l) => x + (l.qty - (l.returnedQty || 0)) * (l.cost || 0), 0), 0);
  const byMethod = {}, bySeller = {}, byProduct = {}, bySupplier = {};
  for (const i of invs) {
    byMethod[i.paymentMethod] = r2((byMethod[i.paymentMethod] || 0) + i.total - (i.returnedAmount || 0));
    bySeller[i.sellerName] = r2((bySeller[i.sellerName] || 0) + i.total - (i.returnedAmount || 0));
    for (const l of i.lines) {
      const netQty = l.qty - (l.returnedQty || 0);
      byProduct[l.name] = byProduct[l.name] || { qty: 0, revenue: 0, profit: 0 };
      byProduct[l.name].qty += netQty;
      byProduct[l.name].revenue = r2(byProduct[l.name].revenue + netQty * l.price);
      byProduct[l.name].profit = r2(byProduct[l.name].profit + netQty * (l.price - (l.cost || 0)));
      for (const a of l.allocations || []) {
        if (!a.supplierId) continue;
        const sup = supplierById(state, a.supplierId);
        const key = sup ? sup.name : a.supplierId;
        bySupplier[key] = bySupplier[key] || { qty: 0, cost: 0 };
        bySupplier[key].qty += a.qty;
        bySupplier[key].cost = r2(bySupplier[key].cost + a.qty * a.unitCost);
      }
    }
  }
  const expenses = state.expenses.filter((e) => e.date >= from && e.date <= to && !e.deletedAt)
    .reduce((s, e) => s + e.amount, 0);
  return { invoicesCount: invs.length, totalSales: r2(total), totalCost: r2(cost),
    grossProfit: r2(total - cost), expenses: r2(expenses), netProfit: r2(total - cost - expenses),
    byMethod, bySeller, byProduct, bySupplier };
}

/* ---------- تصدير CSV ---------- */
function toCSV(rows) {
  const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  return '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

/* ---------- استيراد ترحيل من نظام قديم ---------- */
function validateMigration(data) {
  const errors = [], warnings = [];
  if (!data || typeof data !== 'object') return { ok: false, errors: ['الملف ليس JSON صالحًا'], warnings, counts: {}, totals: {} };
  const sections = ['products', 'customers', 'invoices', 'tickets', 'suppliers', 'employees'];
  const counts = {};
  for (const s of sections) {
    if (data[s] != null && !Array.isArray(data[s])) errors.push('قسم ' + s + ' ليس قائمة');
    counts[s] = Array.isArray(data[s]) ? data[s].length : 0;
  }
  if (data.counts) {
    for (const s of sections) {
      if (data.counts[s] != null && data.counts[s] !== counts[s]) {
        errors.push('عدد ' + s + ' في الملف (' + counts[s] + ') لا يطابق العدّاد المعلن (' + data.counts[s] + ')');
      }
    }
  } else warnings.push('لا توجد عدّادات معلنة في الملف للمطابقة');
  const invoicesTotal = r2((data.invoices || []).reduce((s, i) => s + (Number(i.total) || 0), 0));
  const productsStockValue = r2((data.products || []).reduce((s, p) => s + (Number(p.stock) || 0) * (Number(p.costPrice) || 0), 0));
  const totals = { invoicesTotal, productsStockValue };
  if (data.totals) {
    if (data.totals.invoicesTotal != null && Math.abs(r2(data.totals.invoicesTotal) - invoicesTotal) > 0.01) {
      errors.push('مجموع الفواتير المحسوب (' + invoicesTotal + ') لا يطابق المعلن (' + data.totals.invoicesTotal + ')');
    }
    if (data.totals.productsStockValue != null && Math.abs(r2(data.totals.productsStockValue) - productsStockValue) > 0.01) {
      errors.push('قيمة المخزون المحسوبة (' + productsStockValue + ') لا تطابق المعلنة (' + data.totals.productsStockValue + ')');
    }
  } else warnings.push('لا توجد مجاميع معلنة في الملف للمطابقة');
  for (const e of data.employees || []) {
    if (e.password || e.hash) warnings.push('تم تجاهل كلمة سر موظف في الملف — لا تُستورد كلمات السر أبدًا');
  }
  return { ok: errors.length === 0, errors, warnings, counts, totals };
}

function importMigration(state, user, data) {
  requirePerm(user, 'settings.import');
  const v = validateMigration(data);
  if (!v.ok) throw new Error('فشل التحقق من ملف الترحيل: ' + v.errors.join('؛ '));
  const report = { products: 0, productsSkipped: 0, customers: 0, customersSkipped: 0,
    invoices: 0, tickets: 0, suppliers: 0, employees: 0, stockUnits: 0, invoicesTotal: 0 };
  if (data.shop) {
    for (const k of ['shopName', 'branch', 'phone', 'address']) {
      if (data.shop[k]) state.settings[k] = data.shop[k];
    }
  }
  const supplierMap = {};
  for (const s of data.suppliers || []) {
    let sup = state.suppliers.find((x) => !x.deletedAt && x.name === s.name);
    if (!sup) {
      sup = { id: uid(), name: s.name || 'مورد', phone: s.phone || '', address: s.address || '', note: s.note || '', createdAt: nowISO() };
      state.suppliers.push(sup); report.suppliers++;
    }
    if (s.id) supplierMap[s.id] = sup.id;
    supplierMap[s.name] = sup.id;
  }
  const productMap = {};
  for (const p of data.products || []) {
    const sku = p.sku || p.barcode || '';
    let prod = sku ? state.products.find((x) => !x.deletedAt && x.sku === sku) : null;
    if (prod) { report.productsSkipped++; }
    else {
      prod = { id: uid(), sku: sku || ('SKU-' + uid().slice(0, 6).toUpperCase()), name: p.name || 'صنف',
        category: p.category || 'أخرى', type: p.type === 'service' ? 'service' : 'product',
        salePrice: r2(p.salePrice), costPrice: r2(p.costPrice), lowStock: Number(p.lowStock) || 2,
        location: p.location || '', createdAt: nowISO() };
      state.products.push(prod); report.products++;
      const stock = Number(p.stock) || 0;
      if (stock > 0 && prod.type === 'product') {
        state.lots.push({ id: uid(), productId: prod.id,
          supplierId: supplierMap[p.supplierId] || supplierMap[p.supplierName] || null,
          poId: null, poNumber: 'ترحيل', qtyInitial: stock, qtyRemaining: stock, reserved: 0,
          soldQty: 0, returnedQty: 0, unitCost: r2(p.costPrice), agreement: 'direct', receivedAt: nowISO() });
        report.stockUnits += stock;
      }
    }
    if (p.id) productMap[p.id] = prod.id;
    productMap[p.name] = prod.id;
  }
  const customerMap = {};
  for (const c of data.customers || []) {
    let cust = c.phone ? state.customers.find((x) => !x.deletedAt && x.phone === c.phone) : null;
    if (cust) report.customersSkipped++;
    else {
      cust = { id: uid(), name: c.name || 'عميل', phone: c.phone || '', address: c.address || '', note: c.note || '', createdAt: nowISO() };
      state.customers.push(cust); report.customers++;
    }
    if (c.id) customerMap[c.id] = cust.id;
    if (c.phone) customerMap[c.phone] = cust.id;
  }
  for (const inv of data.invoices || []) {
    const lines = (inv.lines || inv.items || []).map((l) => ({
      productId: productMap[l.productId] || productMap[l.name] || null,
      name: l.name || 'بند مرحّل', type: 'product', qty: Number(l.qty) || 1,
      price: r2(l.price), cost: r2(l.cost), allocations: [], returnedQty: 0
    }));
    const total = r2(inv.total != null ? inv.total : lines.reduce((s, l) => s + l.qty * l.price, 0));
    state.invoices.push({
      id: uid(), number: inv.number || nextNumber(state, 'invoice'),
      date: inv.date || todayStr(), at: inv.at || nowISO(),
      customerId: customerMap[inv.customerId] || customerMap[inv.customerPhone] || null,
      customerName: inv.customerName || 'عميل مرحّل', customerPhone: inv.customerPhone || '',
      lines, subtotal: r2(inv.subtotal != null ? inv.subtotal : total),
      discount: r2(inv.discount || 0), tax: r2(inv.tax || 0), total,
      paid: r2(inv.paid != null ? inv.paid : total),
      balance: r2(inv.balance != null ? inv.balance : 0), change: 0,
      paymentMethod: inv.paymentMethod || 'cash', sellerId: null, sellerName: inv.sellerName || 'مرحّل',
      status: inv.status === 'cancelled' ? 'cancelled' : 'active',
      source: 'migration', sourceRef: '', note: inv.note || '', returnedAmount: 0
    });
    report.invoices++; report.invoicesTotal = r2(report.invoicesTotal + total);
  }
  for (const t of data.tickets || []) {
    state.tickets.push({
      id: uid(), number: t.number || nextNumber(state, 'ticket'),
      date: t.date || todayStr(), at: t.at || nowISO(),
      customerId: customerMap[t.customerId] || customerMap[t.customerPhone] || null,
      customerName: t.customerName || 'عميل مرحّل', customerPhone: t.customerPhone || '',
      device: t.device || '', model: t.model || '', serial: t.serial || '', fault: t.fault || '',
      accessories: t.accessories || '', estimatedCost: r2(t.estimatedCost), actualCost: r2(t.actualCost),
      deposit: r2(t.deposit), deliveryDate: t.deliveryDate || '', status: t.status || 'received',
      technicianNotes: t.technicianNotes || '', warranty: t.warranty || '', parts: [], source: 'migration'
    });
    report.tickets++;
  }
  for (const e of data.employees || []) {
    if (state.users.some((u) => u.username === e.username)) continue;
    state.users.push({ id: uid(), name: e.name || 'موظف', username: e.username || uid().slice(0, 8),
      role: ROLES[e.role] ? e.role : 'seller', salt: '', hash: '', active: false,
      needsPassword: true, createdAt: nowISO() });
    report.employees++;
  }
  logActivity(state, user, 'النظام', 'استيراد ترحيل',
    'منتجات ' + report.products + '، فواتير ' + report.invoices + '، تذاكر ' + report.tickets);
  report.expectedCounts = v.counts; report.expectedTotals = v.totals;
  report.matched = Math.abs(report.invoicesTotal - v.totals.invoicesTotal) <= 0.01;
  return report;
}

/* نسخة احتياطية كاملة */
function exportBackup(state) {
  return JSON.stringify({ format: 'fawzy-laptop-system-backup', version: 1, exportedAt: nowISO(), state }, null, 2);
}
function importBackup(state, user, text) {
  requirePerm(user, 'settings.import');
  const data = JSON.parse(text);
  if (data.format !== 'fawzy-laptop-system-backup' || !data.state) throw new Error('ليست نسخة احتياطية صالحة من هذا النظام');
  const fresh = emptyState();
  for (const k of Object.keys(fresh)) if (data.state[k] != null) state[k] = data.state[k];
  logActivity(state, user, 'النظام', 'استعادة نسخة احتياطية', data.exportedAt || '');
  return true;
}

/* ---------- منطق المزامنة السحابية النقي (قابل للاختبار) ----------
   الحالة كاملة في وثيقة واحدة: { json, version, updatedAt, deviceId }
   version عدّاد يزيد مع كل دفع، وupdatedAt (ميلي ثانية) لكسر التعادل
   عند التحرير المتزامن من جهازين — الأحدث يكسب. */
function isCloudEcho(remote, deviceId) {
  return !!(remote && deviceId && remote.deviceId === deviceId);
}
function nextSyncVersion(localVersion, remoteVersion) {
  return Math.max(Number(localVersion) || 0, Number(remoteVersion) || 0) + 1;
}
/* قرار المزامنة عند وصول وثيقة سحابية:
   ignore-echo  صدى كتابة نفس الجهاز
   apply-remote السحابة أحدث — استبدل المحلي (بعد نسخة احتياطية)
   push-local   المحلي أحدث أو لا توجد وثيقة — ادفع المحلي
   ignore-stale الوثيقة أقدم أو مساوية لما عندنا */
function syncDecision(localMeta, remote, deviceId) {
  const local = localMeta || { version: 0, updatedAt: 0 };
  if (!remote || typeof remote.json !== 'string' || !remote.json) return 'push-local';
  if (isCloudEcho(remote, deviceId)) return 'ignore-echo';
  const rv = Number(remote.version) || 0, lv = Number(local.version) || 0;
  const rt = Number(remote.updatedAt) || 0, lt = Number(local.updatedAt) || 0;
  if (rv > lv) return 'apply-remote';
  if (rv < lv) return 'push-local';
  if (rt > lt) return 'apply-remote';
  return 'ignore-stale';
}
function cloudErrorMessage(code) {
  const map = {
    'auth/invalid-email': 'صيغة البريد الإلكتروني غير صحيحة',
    'auth/user-not-found': 'لا يوجد حساب بهذا البريد — أنشئ حسابًا أول مرة',
    'auth/wrong-password': 'كلمة السر غير صحيحة',
    'auth/invalid-credential': 'البريد أو كلمة السر غير صحيحة',
    'auth/email-already-in-use': 'هذا البريد مسجل بالفعل — سجّل الدخول بدل إنشاء حساب',
    'auth/weak-password': 'كلمة السر ضعيفة — استخدم 6 أحرف على الأقل',
    'auth/network-request-failed': 'لا يوجد اتصال بالإنترنت — تحقق من الشبكة وحاول مجددًا',
    'auth/too-many-requests': 'محاولات كثيرة — انتظر قليلًا ثم حاول مجددًا',
    'auth/operation-not-allowed': 'تسجيل الدخول بالبريد غير مفعّل في مشروع Firebase',
    'permission-denied': 'مرفوض من قواعد أمان Firestore — تأكد من نشر القواعد الصحيحة',
    'unavailable': 'الخدمة السحابية غير متاحة حاليًا — سيستمر العمل محليًا وتتم المزامنة عند عودة الاتصال'
  };
  return map[code] || 'حدث خطأ في الاتصال السحابي — حاول مجددًا';
}

const Core = { r2, uid, emptyState, ROLES, PERMISSIONS, PERMISSION_LABELS, can, requirePerm, logActivity, nextNumber,
  isCloudEcho, nextSyncVersion, syncDecision, cloudErrorMessage,
  productById, supplierById, customerById, lotsOf, stockQty, reservedQty, availableQty,
  planAllocation, applyAllocation, supplierOwed, supplierStatement, customerBalance,
  invoiceTotals, createInvoice, returnInvoice, cancelInvoice,
  createPurchaseOrder, receivePurchaseOrder, cancelPurchaseOrder, purchaseReturn,
  createSalesOrder, confirmSalesOrder, cancelSalesOrder, deliverSalesOrder,
  addCashMove, cashBalance, salesReport, toCSV, validateMigration, importMigration,
  exportBackup, importBackup };
if (typeof module !== 'undefined' && module.exports) module.exports = Core;

/* ============================================================
   واجهة المستخدم (متصفح فقط)
   ============================================================ */
if (typeof document !== 'undefined') {
let S = emptyState();
let currentUser = null;
let view = 'dashboard';
let page = 1;
const PAGE_SIZE = 25;
let filters = {};
let cart = []; // {productId, qty, price, lotId}
let posCategory = 'all';
let loginFails = { count: 0, lockedUntil: 0 };

/* ---------- تخزين IndexedDB ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open('fawzy-laptop-system', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => { DB.db = req.result; res(); };
      req.onerror = () => rej(req.error);
    });
  },
  get(key) {
    return new Promise((res) => {
      try {
        const tx = DB.db.transaction('kv', 'readonly').objectStore('kv').get(key);
        tx.onsuccess = () => res(tx.result);
        tx.onerror = () => res(null);
      } catch (e) { res(null); }
    });
  },
  set(key, val) {
    return new Promise((res) => {
      try {
        const tx = DB.db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
        tx.onsuccess = () => res(true); tx.onerror = () => res(false);
      } catch (e) { res(false); }
    });
  }
};
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => DB.set('state', JSON.parse(JSON.stringify(S))), 120);
  scheduleCloudPush();
}
async function loadState() {
  try {
    await DB.open();
    const saved = await DB.get('state');
    if (saved && saved.version) { S = Object.assign(emptyState(), saved); return; }
  } catch (e) { /* أول تشغيل */ }
  const ls = localStorage.getItem('fls-state');
  if (ls) { try { S = Object.assign(emptyState(), JSON.parse(ls)); } catch (e) {} }
}
setInterval(() => { try { localStorage.setItem('fls-state', JSON.stringify(S)); } catch (e) {} }, 4000);

/* ---------- المزامنة السحابية الاختيارية (Firebase) ----------
   بلا إعداد في cloud-config.js يعمل النظام محليًا كما هو تمامًا.
   عند التفعيل: دخول سحابي بالبريد أولًا، ثم دخول الموظفين كالمعتاد،
   والحالة كاملة تُزامَن كوثيقة واحدة shops/{uid}/state/main.
   الحفظ المحلي يبقى الأساس دائمًا؛ السحابة طبقة فوقه. */
const CLOUD_CFG = (typeof window !== 'undefined' && window.FAWZY_CLOUD_CONFIG) || null;
const cloudEnabled = !!(CLOUD_CFG && CLOUD_CFG.apiKey && CLOUD_CFG.authDomain && CLOUD_CFG.projectId && CLOUD_CFG.appId);
let cloudUser = null;          // مستخدم Firebase الحالي
let cloudDocRef = null;
let cloudUnsub = null;
let cloudReady = false;        // اكتملت أول قراءة سحابية (قبلها لا دفع حتى لا نكتب فوق الأحدث)
let cloudDirty = false;        // توجد تعديلات محلية لم تُدفع بعد
let cloudPushTimer = null;
let cloudBypass = false;       // اختار المستخدم المتابعة محليًا عند تعذر الاتصال
let pendingRemote = null;      // تحديث سحابي مؤجل حتى إغلاق النافذة المفتوحة
let lastRemoteVersion = 0;     // أعلى نسخة سحابية رأيناها
let cloudInitDone = false;     // حُمّل SDK وبدأت مراقبة الدخول السحابي
let syncStatus = cloudEnabled ? 'offline' : 'local';
const SYNC_LABELS = { local: '💾 محلي فقط', online: '☁️ متصل — متزامن', syncing: '☁️ جارٍ الحفظ…', offline: '⚠️ غير متصل — يعمل محليًا' };
function deviceId() {
  let id = localStorage.getItem('fls-device-id');
  if (!id) { id = 'dev-' + uid(); localStorage.setItem('fls-device-id', id); }
  return id;
}
function syncMeta() {
  try {
    const m = JSON.parse(localStorage.getItem('fls-sync-meta') || 'null');
    if (m && cloudUser && m.uid === cloudUser.uid) return m;
  } catch (e) {}
  return { uid: cloudUser ? cloudUser.uid : '', version: 0, updatedAt: 0 };
}
function setSyncMeta(version, updatedAt) {
  try { localStorage.setItem('fls-sync-meta', JSON.stringify({ uid: cloudUser ? cloudUser.uid : '', version, updatedAt })); } catch (e) {}
}
function setSyncStatus(st) {
  syncStatus = st;
  const chip = document.getElementById('sync-chip');
  if (chip) { chip.textContent = SYNC_LABELS[st]; chip.className = 'sync-chip ' + st; }
}
function syncChipHTML() {
  return '<span id="sync-chip" class="sync-chip ' + syncStatus + '" title="حالة المزامنة السحابية">' + SYNC_LABELS[syncStatus] + '</span>';
}
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('sdk-load-failed'));
    document.head.appendChild(s);
  });
}
async function loadFirebaseSDK() {
  if (window.firebase && window.firebase.auth && window.firebase.firestore) return;
  const base = 'https://www.gstatic.com/firebasejs/10.12.2/';
  await loadScript(base + 'firebase-app-compat.js');
  await loadScript(base + 'firebase-auth-compat.js');
  await loadScript(base + 'firebase-firestore-compat.js');
}
function scheduleCloudPush() {
  if (!cloudEnabled || !cloudUser || cloudBypass) return;
  cloudDirty = true;
  clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(pushCloud, 1500);
}
async function pushCloud() {
  if (!cloudEnabled || !cloudUser || !cloudDocRef || !cloudReady || !S.users.length) return;
  if (!navigator.onLine) { setSyncStatus('offline'); return; }
  setSyncStatus('syncing');
  const meta = syncMeta();
  const version = nextSyncVersion(meta.version, lastRemoteVersion);
  const updatedAt = Date.now();
  const snapshot = JSON.stringify(S);
  try {
    await cloudDocRef.set({ json: snapshot, version, updatedAt, deviceId: deviceId() });
    setSyncMeta(version, updatedAt);
    if (JSON.stringify(S) === snapshot) cloudDirty = false;
    setSyncStatus('online');
    if (cloudDirty) scheduleCloudPush();
  } catch (e) {
    setSyncStatus('offline');
    console.warn('cloud push failed', e && e.code);
  }
}
async function backupBeforeCloudReplace() {
  try {
    const prev = (await DB.get('pre-cloud-backups')) || [];
    prev.push({ at: nowISO(), state: JSON.parse(JSON.stringify(S)) });
    await DB.set('pre-cloud-backups', prev.slice(-3));
  } catch (e) {}
}
async function applyRemoteState(remote) {
  let parsed;
  try { parsed = JSON.parse(remote.json); } catch (e) { return; }
  if (!parsed || !Array.isArray(parsed.users) || !parsed.users.length) return;
  await backupBeforeCloudReplace();
  S = Object.assign(emptyState(), parsed);
  await DB.set('state', JSON.parse(JSON.stringify(S)));
  try { localStorage.setItem('fls-state', JSON.stringify(S)); } catch (e) {}
  setSyncMeta(Number(remote.version) || 0, Number(remote.updatedAt) || 0);
  cloudDirty = false;
  if (currentUser && !S.users.some((u) => u.id === currentUser.id && u.active && !u.needsPassword)) {
    currentUser = null;
    localStorage.removeItem('fls-session');
  }
  render();
  toast('تم تحديث البيانات من جهاز آخر — حُفظت نسخة احتياطية محلية من حالتك السابقة');
}
function onCloudSnapshot(snap) {
  const remote = snap.exists ? snap.data() : null;
  if (remote) lastRemoteVersion = Math.max(lastRemoteVersion, Number(remote.version) || 0);
  const decision = syncDecision(syncMeta(), remote, deviceId());
  const first = !cloudReady;
  cloudReady = true;
  if (decision === 'apply-remote') {
    if (document.querySelector('#modal-root .modal-back')) { pendingRemote = remote; }
    else applyRemoteState(remote);
    setSyncStatus('online');
  } else if (decision === 'push-local') {
    if (S.users.length) { cloudDirty = true; pushCloud(); }
    else setSyncStatus('online');
  } else {
    if (remote && decision === 'ignore-echo') setSyncMeta(Number(remote.version) || 0, Number(remote.updatedAt) || 0);
    setSyncStatus(navigator.onLine ? 'online' : 'offline');
    if (first && cloudDirty) scheduleCloudPush();
  }
}
setInterval(() => {
  if (pendingRemote && !document.querySelector('#modal-root .modal-back')) {
    const r = pendingRemote; pendingRemote = null;
    if (syncDecision(syncMeta(), r, deviceId()) === 'apply-remote') applyRemoteState(r);
  }
}, 2000);
window.addEventListener('online', () => { if (cloudUser) { setSyncStatus('online'); if (cloudDirty) scheduleCloudPush(); } });
window.addEventListener('offline', () => { if (cloudEnabled && !cloudBypass) setSyncStatus('offline'); });
function startCloudSync(user) {
  cloudUser = user;
  cloudReady = false;
  cloudDocRef = window.firebase.firestore().doc('shops/' + user.uid + '/state/main');
  if (cloudUnsub) cloudUnsub();
  cloudUnsub = cloudDocRef.onSnapshot(onCloudSnapshot, (err) => {
    console.warn('cloud listener error', err && err.code);
    setSyncStatus('offline');
    if (err && err.code === 'permission-denied') toast(cloudErrorMessage('permission-denied'), true);
  });
}
async function cloudSignOut() {
  try { if (cloudUnsub) cloudUnsub(); } catch (e) {}
  cloudUnsub = null; cloudDocRef = null; cloudUser = null; cloudReady = false;
  currentUser = null;
  localStorage.removeItem('fls-session');
  try { await window.firebase.auth().signOut(); } catch (e) {}
  setSyncStatus('offline');
  render();
}
function renderCloudAuth(errMsg) {
  const app = $('#app');
  app.innerHTML = '<div class="authwrap"><div class="card authcard"><div class="logo">F</div>' +
    '<h1>الدخول السحابي</h1><p class="sub">حسابك السحابي الخاص لمزامنة الكمبيوتر والموبايل — بعده يأتي دخول الموظفين كالمعتاد</p>' +
    (errMsg ? '<div class="alert red">' + esc(errMsg) + '</div>' : '') +
    '<form id="cloud-form">' +
    field('البريد الإلكتروني', 'email', '', 'email', 'required autocomplete="email" dir="ltr"') +
    '<div class="field"><label>كلمة السر السحابية</label><div class="passwrap"><input name="password" type="password" required minlength="6" autocomplete="current-password">' +
    '<button type="button" class="toggle-pass">👁</button></div></div>' +
    '<button class="btn" style="width:100%" id="cloud-login">دخول سحابي</button>' +
    '<button class="btn ghost" style="width:100%;margin-top:10px" type="button" id="cloud-local">متابعة محليًا دون مزامنة</button>' +
    '<p class="small muted" style="margin-top:12px">كلمة السر لا تُحفظ في النظام أبدًا؛ يتحقق منها Firebase مباشرة. ' +
    'استخدم نفس الحساب على الكمبيوتر والموبايل لتصل البيانات نفسها للجهازين.</p></form></div></div>';
  $('.toggle-pass').onclick = () => { const i = $('input[name=password]'); i.type = i.type === 'password' ? 'text' : 'password'; };
  const creds = () => {
    const fd = new FormData($('#cloud-form'));
    return { email: String(fd.get('email') || '').trim(), password: String(fd.get('password') || '') };
  };
  $('#cloud-form').onsubmit = async (e) => {
    e.preventDefault();
    const c = creds();
    if (!window.firebase) { renderCloudAuth('خدمة المزامنة غير محملة — تحقق من الإنترنت وأعد تحميل الصفحة، أو تابع محليًا'); return; }
    try { await window.firebase.auth().signInWithEmailAndPassword(c.email, c.password); }
    catch (err) { renderCloudAuth(cloudErrorMessage(err && err.code)); }
  };
  $('#cloud-local').onclick = () => { cloudBypass = true; setSyncStatus('local'); render(); };
}
async function initCloud() {
  if (!cloudEnabled) return;
  try {
    await loadFirebaseSDK();
    if (!window.firebase.apps.length) window.firebase.initializeApp(CLOUD_CFG);
  } catch (e) {
    setSyncStatus('offline');
    renderCloudAuth('تعذر تحميل خدمة المزامنة — تحقق من الإنترنت، أو تابع محليًا وستعمل كل الوظائف على هذا الجهاز');
    return;
  }
  cloudInitDone = true;
  window.firebase.auth().onAuthStateChanged((user) => {
    if (user) {
      cloudBypass = false;
      startCloudSync(user);
      render();
    } else if (!cloudBypass) {
      cloudUser = null;
      renderCloudAuth();
    }
  });
}

/* ---------- كلمات السر ---------- */
async function hashPassword(password, salt) {
  const data = new TextEncoder().encode(salt + '::' + password);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function setUserPassword(user, password) {
  user.salt = uid() + uid();
  user.hash = await hashPassword(password, user.salt);
  user.needsPassword = false;
}

/* ---------- أدوات واجهة ---------- */
const $ = (sel, el) => (el || document).querySelector(sel);
const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
const money = (n) => r2(n).toLocaleString('ar-EG', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' ' + S.settings.currency;
function toast(msg, isErr) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '');
  t.textContent = msg;
  $('#toast-root').appendChild(t);
  setTimeout(() => t.remove(), 4200);
}
function openModal(title, bodyHTML, onSubmit, opts) {
  opts = opts || {};
  const root = $('#modal-root');
  root.innerHTML = '<div class="modal-back"><div class="modal' + (opts.wide ? ' wide' : '') + '">' +
    '<h3>' + esc(title) + '</h3><form id="modal-form">' + bodyHTML +
    '<div class="foot"><button type="submit" class="btn">' + esc(opts.submitText || 'حفظ') + '</button>' +
    '<button type="button" class="btn ghost" id="modal-cancel">إلغاء</button></div></form></div></div>';
  const close = () => { root.innerHTML = ''; };
  $('#modal-cancel').onclick = close;
  $('.modal-back').addEventListener('mousedown', (e) => { if (e.target.classList.contains('modal-back')) close(); });
  if (opts.onOpen) opts.onOpen($('#modal-form'));
  $('#modal-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const data = {}; fd.forEach((v, k) => { data[k] = v; });
    try {
      const keep = await onSubmit(data, e.target);
      if (!keep) close();
      save(); render();
    } catch (err) { toast(err.message, true); }
  };
  const first = $('#modal-form input, #modal-form select, #modal-form textarea');
  if (first) first.focus();
  return close;
}
function confirmDialog(title, text, onYes, danger) {
  openModal(title, '<p>' + esc(text) + '</p>', async () => { await onYes(); },
    { submitText: danger ? 'نعم، تأكيد' : 'تأكيد' });
}
function field(label, name, value, type, extra) {
  return '<div class="field"><label>' + esc(label) + '</label><input name="' + name + '" type="' + (type || 'text') +
    '" value="' + esc(value == null ? '' : value) + '" ' + (extra || '') + '></div>';
}
function selectField(label, name, options, value) {
  return '<div class="field"><label>' + esc(label) + '</label><select name="' + name + '">' +
    options.map((o) => '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(value) ? ' selected' : '') + '>' + esc(o[1]) + '</option>').join('') +
    '</select></div>';
}
function paginate(items) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  if (page > pages) page = pages;
  return { rows: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), pages };
}
function pagerHTML(pages) {
  if (pages <= 1) return '';
  return '<div class="pager"><button class="btn ghost small" data-act="page-prev">السابق</button>' +
    '<span>صفحة ' + page + ' من ' + pages + '</span>' +
    '<button class="btn ghost small" data-act="page-next">التالي</button></div>';
}
function download(filename, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: type || 'text/plain;charset=utf-8' }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
function printHTML(title, bodyHTML) {
  const root = $('#print-root');
  root.classList.remove('hidden');
  root.innerHTML = '<div class="print-actions"><button class="btn" onclick="window.print()">🖨 طباعة</button>' +
    '<button class="btn ghost" id="print-close">إغلاق المعاينة</button></div>' +
    '<div class="print-sheet' + (S.settings.printSize === 'thermal' ? ' thermal' : '') + '">' + bodyHTML + '</div>';
  $('#print-close').onclick = () => { root.classList.add('hidden'); root.innerHTML = ''; };
  root.scrollIntoView({ behavior: 'smooth' });
}
function shopHeaderHTML() {
  const s = S.settings;
  return '<div style="text-align:center;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:14px">' +
    '<h2>' + esc(s.shopName || 'مركز الصيانة والمبيعات') + '</h2>' +
    '<div>' + esc(s.branch) + (s.phone ? ' — ' + esc(s.phone) : '') + '</div>' +
    '<div>' + esc(s.address) + '</div></div>';
}
function invoicePrintHTML(inv) {
  const rows = inv.lines.map((l, i) => '<tr><td>' + (i + 1) + '</td><td>' + esc(l.name) + '</td><td>' + l.qty +
    '</td><td>' + r2(l.price) + '</td><td>' + r2(l.qty * l.price) + '</td></tr>').join('');
  return shopHeaderHTML() +
    '<div class="row" style="justify-content:space-between"><strong>فاتورة بيع ' + esc(inv.number) + '</strong><span>' + esc(inv.date) + '</span></div>' +
    '<p>العميل: ' + esc(inv.customerName) + (inv.customerPhone ? ' — ' + esc(inv.customerPhone) : '') + '<br>البائع: ' + esc(inv.sellerName) + '</p>' +
    '<table><thead><tr><th>#</th><th>الصنف</th><th>كمية</th><th>سعر</th><th>إجمالي</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<div style="margin-top:12px;text-align:left">' +
    '<div>المجموع: ' + r2(inv.subtotal) + '</div>' +
    (inv.discount ? '<div>خصم: ' + r2(inv.discount) + '</div>' : '') +
    (inv.tax ? '<div>ضريبة: ' + r2(inv.tax) + '</div>' : '') +
    '<div><strong>الإجمالي: ' + r2(inv.total) + ' ' + esc(S.settings.currency) + '</strong></div>' +
    '<div>المدفوع: ' + r2(inv.paid) + '</div><div>المتبقي: ' + r2(inv.balance) + '</div></div>' +
    '<p style="margin-top:14px;font-size:12px">' + esc(S.settings.warrantyText) + '<br>' + esc(S.settings.invoiceFooter) + '</p>';
}
const PAYMENT_METHODS = [['cash','كاش'],['vodafone','فودافون كاش'],['instapay','إنستاباي'],['card','كارت'],['credit','آجل']];
const payName = (m) => (PAYMENT_METHODS.find((x) => x[0] === m) || [m, m])[1];
const STATUS_PILLS = {
  draft: ['gray','مسودة'], sent: ['blue','مرسل'], partial: ['amber','مستلم جزئيًا'], received: ['green','مستلم كليًا'],
  cancelled: ['red','ملغي'], reserved: ['amber','محجوز'], invoiced: ['green','مفوتر / مسلّم'],
  active: ['green','سارية'], returned: ['red','مرتجعة'], 'partial-return': ['amber','مرتجع جزئي'],
  received_ticket: ['blue','مستلم'], inspection: ['amber','فحص / صيانة'], waiting_part: ['amber','انتظار قطعة غيار'],
  ready: ['green','جاهز للتسليم'], delivered: ['gray','تم التسليم']
};
function pill(status) {
  const p = STATUS_PILLS[status] || ['gray', status];
  return '<span class="pill ' + p[0] + '">' + esc(p[1]) + '</span>';
}

/* ---------- الإعداد والدخول ---------- */
function renderAuth() {
  const app = $('#app');
  if (!S.users.length) {
    app.innerHTML = '<div class="authwrap"><div class="card authcard"><div class="logo">F</div>' +
      '<h1>إعداد النظام لأول مرة</h1><p class="sub">بيانات محلك وحساب المدير — تبدأ بقاعدة فارغة تمامًا</p>' +
      '<form id="setup-form">' +
      field('اسم المحل', 'shopName', '', 'text', 'required placeholder="مثال: فوزي لصيانة وبيع اللابتوب"') +
      '<div class="grid g2">' + field('الفرع', 'branch') + field('الهاتف', 'phone', '', 'tel') + '</div>' +
      field('العنوان', 'address') +
      '<div class="grid g2">' + field('اسم المدير', 'adminName', 'محمد فوزي', 'text', 'required') +
      field('اسم المستخدم', 'username', 'admin', 'text', 'required') + '</div>' +
      '<div class="field"><label>كلمة السر</label><div class="passwrap"><input name="password" type="password" required minlength="6">' +
      '<button type="button" class="toggle-pass">👁</button></div></div>' +
      '<button class="btn" style="width:100%">إنشاء النظام والبدء</button></form></div></div>';
    $('.toggle-pass').onclick = (e) => { const i = $('input[name=password]'); i.type = i.type === 'password' ? 'text' : 'password'; };
    $('#setup-form').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target); const d = {}; fd.forEach((v, k) => d[k] = v);
      S.settings.shopName = d.shopName; S.settings.branch = d.branch;
      S.settings.phone = d.phone; S.settings.address = d.address;
      const admin = { id: uid(), name: d.adminName, username: d.username, role: 'manager', active: true, createdAt: nowISO() };
      await setUserPassword(admin, d.password);
      S.users.push(admin);
      logActivity(S, admin, 'النظام', 'إعداد أول تشغيل', d.shopName);
      currentUser = admin;
      localStorage.setItem('fls-session', admin.id);
      save(); render();
      toast('أهلًا بك يا ' + admin.name + ' — النظام جاهز');
    };
    return;
  }
  app.innerHTML = '<div class="authwrap"><div class="card authcard"><div class="logo">F</div>' +
    '<h1>' + esc(S.settings.shopName || 'نظام المحل') + '</h1><p class="sub">تسجيل الدخول لإدارة الصيانة والمبيعات والمخزون</p>' +
    '<form id="login-form">' + field('اسم المستخدم', 'username', '', 'text', 'required autocomplete="username"') +
    '<div class="field"><label>كلمة السر</label><div class="passwrap"><input name="password" type="password" required autocomplete="current-password">' +
    '<button type="button" class="toggle-pass">👁</button></div></div>' +
    '<button class="btn" style="width:100%">دخول</button>' +
    (cloudUser ? '<button class="btn ghost" style="width:100%;margin-top:10px" type="button" id="reset-manager">نسيت كلمة سر المدير — تعيين كلمة جديدة بحسابك السحابي</button>' : '') +
    '</form></div></div>';
  const rb = $('#reset-manager');
  if (rb) rb.onclick = async () => {
    const manager = S.users.find((u) => u.role === 'manager' && u.active);
    if (!manager) { toast('لا يوجد حساب مدير', true); return; }
    const p1 = prompt('اكتب كلمة سر جديدة للمدير (6 أحرف على الأقل)');
    if (!p1 || p1.length < 6) { toast('كلمة السر قصيرة', true); return; }
    const p2 = prompt('اكتبها مرة تانية للتأكيد');
    if (p1 !== p2) { toast('الكلمتان غير متطابقتين', true); return; }
    await setUserPassword(manager, p1);
    logActivity(S, manager, 'النظام', 'إعادة تعيين كلمة سر المدير بالحساب السحابي', '');
    save();
    toast('تم تعيين كلمة سر جديدة — ادخل باسم المستخدم ' + manager.username);
  };
  $('.toggle-pass').onclick = () => { const i = $('input[name=password]'); i.type = i.type === 'password' ? 'text' : 'password'; };
  $('#login-form').onsubmit = async (e) => {
    e.preventDefault();
    if (Date.now() < loginFails.lockedUntil) {
      toast('محاولات كثيرة خاطئة — انتظر ' + Math.ceil((loginFails.lockedUntil - Date.now()) / 1000) + ' ثانية', true); return;
    }
    const fd = new FormData(e.target);
    const user = S.users.find((u) => u.username === fd.get('username'));
    if (!user || !user.active || user.needsPassword) { toast('اسم المستخدم غير موجود أو الحساب غير مفعّل', true); return; }
    const hash = await hashPassword(fd.get('password'), user.salt);
    if (hash !== user.hash) {
      loginFails.count++;
      if (loginFails.count >= 5) { loginFails.lockedUntil = Date.now() + 60000; loginFails.count = 0; }
      toast('كلمة السر غير صحيحة', true); return;
    }
    loginFails.count = 0;
    currentUser = user;
    localStorage.setItem('fls-session', user.id);
    logActivity(S, user, 'النظام', 'تسجيل دخول', '');
    save(); render();
  };
}

/* ---------- الهيكل والتنقل ---------- */
const NAV = [
  ['dashboard', '🏠', 'لوحة التحكم', 'dashboard'],
  ['pos', '🧾', 'نقطة البيع', 'pos'],
  ['salesOrders', '📋', 'أوامر البيع', 'salesOrders'],
  ['purchaseOrders', '🛒', 'أوامر الشراء', 'purchaseOrders'],
  ['suppliers', '🏪', 'المحلات الموردة', 'suppliers'],
  ['maintenance', '🔧', 'الصيانة', 'tickets'],
  ['inventory', '📦', 'المخزون', 'inventory.view'],
  ['invoices', '🧮', 'الفواتير', 'invoices.view'],
  ['customers', '👥', 'العملاء', 'customers.view'],
  ['expenses', '💸', 'المصروفات والخزنة', 'expenses'],
  ['reports', '📊', 'التقارير', 'reports'],
  ['employees', '🧑‍💼', 'الموظفون', 'employees'],
  ['activity', '🕘', 'سجل النشاط', 'activity.view'],
  ['trash', '🗑', 'سلة المحذوفات', 'trash'],
  ['settings', '⚙️', 'الإعدادات والنسخ', 'settings']
];
function lowStockCount() {
  return S.products.filter((p) => !p.deletedAt && p.type === 'product' && availableQty(S, p.id) <= (p.lowStock || 0)).length;
}
function render() {
  if (cloudEnabled && cloudInitDone && !cloudUser && !cloudBypass) { renderCloudAuth(); return; }
  if (!currentUser) { renderAuth(); return; }
  const navHTML = NAV.filter((n) => can(currentUser, n[3])).map((n) =>
    '<button data-nav="' + n[0] + '" class="' + (view === n[0] ? 'active' : '') + '"><span class="ico">' + n[1] + '</span>' + n[2] +
    (n[0] === 'inventory' && lowStockCount() ? '<span class="badge">' + lowStockCount() + '</span>' : '') + '</button>').join('');
  $('#app').innerHTML = '<div class="shell"><aside class="sidebar">' +
    '<div class="brand"><div class="logo">F</div><h1>' + esc(S.settings.shopName || 'نظام المحل') + '</h1>' +
    '<p>' + esc(S.settings.branch || '') + '</p></div>' +
    '<nav class="nav">' + navHTML + '</nav>' +
    '<div style="margin-top:16px" class="small muted">اختصارات: <span class="kbd">Ctrl+K</span> بحث · <span class="kbd">F2</span> بيع · <span class="kbd">F3</span> أمر شراء · <span class="kbd">F4</span> أمر بيع · <span class="kbd">F6</span> صيانة</div>' +
    '</aside><main class="main">' +
    '<div class="topbar"><div><h2>' + esc((NAV.find((n) => n[0] === view) || ['', '', ''])[2]) + '</h2>' +
    '<div class="sub">' + new Date().toLocaleDateString('ar-EG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + '</div></div>' +
    '<div class="spacer"></div>' +
    '<div class="searchbox"><span class="sico">🔍</span><input id="global-search" placeholder="بحث شامل: صنف، عميل، فاتورة، مورد...">' +
    '<div class="search-results hidden" id="search-results"></div></div>' +
    syncChipHTML() +
    '<div class="userchip"><span>' + esc(currentUser.name) + '</span><span class="role">' + ROLES[currentUser.role] + '</span>' +
    '<button class="btn ghost small" data-act="logout">خروج</button>' +
    (cloudEnabled && cloudUser ? '<button class="btn ghost small" id="cloud-logout">خروج سحابي</button>' : '') +
    '</div></div>' +
    '<div id="view-root"></div></main></div>';
  $$('[data-nav]').forEach((b) => b.onclick = () => { view = b.dataset.nav; page = 1; filters = {}; render(); });
  const cl = $('#cloud-logout');
  if (cl) cl.onclick = () => confirmDialog('تسجيل الخروج السحابي', 'ستخرج من الحساب السحابي ومن النظام على هذا الجهاز، وتبقى البيانات المحلية كما هي. متأكد؟', cloudSignOut);
  const gs = $('#global-search');
  gs.oninput = () => globalSearch(gs.value);
  gs.onblur = () => setTimeout(() => $('#search-results').classList.add('hidden'), 200);
  VIEWS[view]($('#view-root'));
}
function globalSearch(q) {
  const box = $('#search-results');
  q = q.trim();
  if (!q) { box.classList.add('hidden'); return; }
  const hits = [];
  S.products.filter((p) => !p.deletedAt && (p.name.includes(q) || (p.sku || '').includes(q))).slice(0, 5)
    .forEach((p) => hits.push(['inventory', '📦 ' + p.name, 'متاح ' + availableQty(S, p.id) + ' — ' + money(p.salePrice)]));
  S.customers.filter((c) => !c.deletedAt && (c.name.includes(q) || (c.phone || '').includes(q))).slice(0, 4)
    .forEach((c) => hits.push(['customers', '👥 ' + c.name, c.phone || '']));
  S.suppliers.filter((s) => !s.deletedAt && s.name.includes(q)).slice(0, 3)
    .forEach((s) => hits.push(['suppliers', '🏪 ' + s.name, 'مستحق ' + money(supplierOwed(S, s.id))]));
  S.invoices.filter((i) => i.number.includes(q) || i.customerName.includes(q)).slice(0, 4)
    .forEach((i) => hits.push(['invoices', '🧾 فاتورة ' + i.number, i.customerName + ' — ' + money(i.total)]));
  S.tickets.filter((t) => t.number.includes(q) || t.customerName.includes(q)).slice(0, 4)
    .forEach((t) => hits.push(['maintenance', '🔧 تذكرة ' + t.number, t.customerName + ' — ' + t.device]));
  S.purchaseOrders.filter((p) => p.number.includes(q)).slice(0, 3)
    .forEach((p) => hits.push(['purchaseOrders', '🛒 أمر شراء ' + p.number, '']));
  S.salesOrders.filter((p) => p.number.includes(q)).slice(0, 3)
    .forEach((p) => hits.push(['salesOrders', '📋 أمر بيع ' + p.number, p.customerName]));
  box.innerHTML = hits.length
    ? hits.map((h) => '<button data-goto="' + h[0] + '">' + esc(h[1]) + '<br><small>' + esc(h[2]) + '</small></button>').join('')
    : '<button>لا نتائج</button>';
  box.classList.remove('hidden');
  $$('[data-goto]', box).forEach((b) => b.onclick = () => { view = b.dataset.goto; page = 1; render(); });
}

/* ---------- لوحة التحكم ---------- */
function viewDashboard(root) {
  const today = todayStr();
  const month = today.slice(0, 7);
  const repToday = salesReport(S, today, today);
  const repMonth = salesReport(S, month + '-01', today);
  const openTickets = S.tickets.filter((t) => !t.deletedAt && !['delivered', 'cancelled'].includes(t.status));
  const ready = openTickets.filter((t) => t.status === 'ready');
  const late = openTickets.filter((t) => t.deliveryDate && t.deliveryDate < today && t.status !== 'ready');
  const custDue = S.customers.filter((c) => !c.deletedAt).reduce((s, c) => s + Math.max(0, customerBalance(S, c.id)), 0);
  const supDue = S.suppliers.filter((s) => !s.deletedAt).reduce((s, x) => s + Math.max(0, supplierOwed(S, x.id)), 0);
  const openPO = S.purchaseOrders.filter((p) => ['sent', 'partial'].includes(p.status));
  const openSO = S.salesOrders.filter((p) => ['draft', 'reserved'].includes(p.status));
  const stat = (lbl, num, hint) => '<div class="card stat"><div class="lbl">' + lbl + '</div><div class="num">' + num + '</div><div class="hint">' + (hint || '') + '</div></div>';
  root.innerHTML =
    '<div class="toolbar">' +
    (can(currentUser, 'pos') ? '<button class="btn" data-act="goto" data-v="pos">🧾 فاتورة بيع جديدة</button>' : '') +
    (can(currentUser, 'purchaseOrders') ? '<button class="btn ghost" data-act="goto" data-v="purchaseOrders">🛒 أمر شراء</button>' : '') +
    (can(currentUser, 'salesOrders') ? '<button class="btn ghost" data-act="goto" data-v="salesOrders">📋 أمر بيع</button>' : '') +
    (can(currentUser, 'tickets.create') ? '<button class="btn ghost" data-act="new-ticket">🔧 استلام جهاز صيانة</button>' : '') +
    '</div>' +
    '<div class="grid g4">' +
    stat('مبيعات اليوم', money(repToday.totalSales), repToday.invoicesCount + ' فاتورة') +
    stat('مبيعات الشهر', money(repMonth.totalSales), 'ربح تقديري ' + money(repMonth.grossProfit)) +
    stat('أجهزة تحت الصيانة', openTickets.length, ready.length + ' جاهزة للتسليم' + (late.length ? ' · <span class="neg">' + late.length + ' متأخرة</span>' : '')) +
    stat('نواقص المخزون', lowStockCount(), 'أصناف وصلت لحد التنبيه') +
    stat('مستحق على العملاء', money(custDue)) +
    stat('مستحق للموردين', money(supDue)) +
    stat('أوامر شراء مفتوحة', openPO.length, openSO.length + ' أمر بيع مفتوح') +
    stat('رصيد الخزنة (كاش)', money(cashBalance(S))) +
    '</div>' +
    '<div class="grid g2" style="margin-top:16px">' +
    '<div class="card"><h3>أحدث الفواتير</h3>' + (S.invoices.length
      ? '<div class="tblwrap"><table><thead><tr><th>رقم</th><th>عميل</th><th>إجمالي</th><th>حالة</th></tr></thead><tbody>' +
        S.invoices.slice(-6).reverse().map((i) => '<tr><td>' + i.number + '</td><td>' + esc(i.customerName) + '</td><td class="money">' + money(i.total) + '</td><td>' + pill(i.status) + '</td></tr>').join('') +
        '</tbody></table></div>'
      : '<div class="empty"><div class="big">🧾</div>لا فواتير بعد — ابدأ من نقطة البيع</div>') + '</div>' +
    '<div class="card"><h3>أحدث تذاكر الصيانة</h3>' + (openTickets.length
      ? '<div class="tblwrap"><table><thead><tr><th>تذكرة</th><th>عميل وجهاز</th><th>حالة</th><th>تكلفة</th></tr></thead><tbody>' +
        openTickets.slice(-6).reverse().map((t) => '<tr><td>' + t.number + '</td><td>' + esc(t.customerName) + '<br><small class="muted">' + esc(t.device) + ' ' + esc(t.model) + '</small></td><td>' + pill(t.status === 'received' ? 'received_ticket' : t.status) + '</td><td class="money">' + money(t.actualCost || t.estimatedCost) + '</td></tr>').join('') +
        '</tbody></table></div>'
      : '<div class="empty"><div class="big">🔧</div>لا أجهزة تحت الصيانة</div>') + '</div></div>';
}

/* ---------- نقطة البيع ---------- */
function viewPOS(root) {
  const cats = ['all', ...new Set(S.products.filter((p) => !p.deletedAt).map((p) => p.category))];
  const q = (filters.q || '').trim();
  let items = S.products.filter((p) => !p.deletedAt &&
    (posCategory === 'all' || p.category === posCategory) &&
    (!q || p.name.includes(q) || (p.sku || '').toLowerCase().includes(q.toLowerCase())));
  const cartTotals = invoiceTotals(cart.map((c) => ({ qty: c.qty, price: c.price })),
    Number(filters.discount || 0), filters.discountType || 'amount', S.settings.taxPercent);
  const paid = Number(filters.paid || 0);
  root.innerHTML = '<div class="poslayout"><div>' +
    '<div class="toolbar"><input id="pos-search" placeholder="🔍 ابحث أو امسح باركود ثم Enter" value="' + esc(q) + '" style="flex:1;min-width:220px">' +
    '<button class="btn ghost" data-act="new-product">+ صنف جديد</button></div>' +
    '<div class="tabs">' + cats.map((c) => '<button data-cat="' + esc(c) + '" class="' + (posCategory === c ? 'active' : '') + '">' + (c === 'all' ? 'الكل' : esc(c)) + '</button>').join('') + '</div>' +
    (items.length ? '<div class="prodgrid">' + items.map((p) => {
      const avail = p.type === 'service' ? '∞' : availableQty(S, p.id);
      const lots = p.type === 'service' ? [] : lotsOf(S, p.id);
      const src = lots.length ? lots.map((l) => {
        const sup = supplierById(S, l.supplierId);
        return (sup ? sup.name : 'مخزون المحل') + ': ' + (l.qtyRemaining - (l.reserved || 0));
      }).join(' · ') : '';
      return '<button class="prod" data-add="' + p.id + '"' + (p.type !== 'service' && avail <= 0 ? ' disabled' : '') + '>' +
        productThumb(p, 'thumb pos') +
        '<div class="nm">' + esc(p.name) + '</div><div class="pr">' + money(p.salePrice) + '</div>' +
        '<div class="st">' + (p.type === 'service' ? 'خدمة' : 'متاح: ' + avail) + (src ? '<br>' + esc(src) : '') + '</div></button>';
    }).join('') + '</div>'
    : '<div class="card empty"><div class="big">📦</div>لا أصناف مطابقة — أضف صنفًا جديدًا أو غيّر البحث</div>') +
    '</div>' +
    '<div class="card"><h3>🧾 فاتورة بيع</h3>' +
    '<div class="grid g2">' +
    selectField('العميل', 'posCustomer', [['', 'عميل نقدي'], ...S.customers.filter((c) => !c.deletedAt).map((c) => [c.id, c.name + (c.phone ? ' — ' + c.phone : '')])], filters.customerId || '') +
    field('اسم عميل سريع', 'posCustomerName', filters.customerName || '') +
    field('هاتف العميل', 'posCustomerPhone', filters.customerPhone || '', 'tel') +
    selectField('طريقة الدفع', 'posMethod', PAYMENT_METHODS, filters.method || 'cash') +
    '</div>' +
    '<div id="cart-lines">' + (cart.length ? cart.map((c, i) => {
      const p = productById(S, c.productId);
      const lots = p && p.type !== 'service' ? lotsOf(S, p.id) : [];
      return '<div class="cartline"><div><strong>' + esc(p ? p.name : '') + '</strong>' +
        (lots.length > 1 ? '<select data-cart-lot="' + i + '" style="margin-top:4px;padding:4px"><option value="">المصدر: الأقدم أولًا (FIFO)</option>' +
          lots.map((l) => { const sup = supplierById(S, l.supplierId); return '<option value="' + l.id + '"' + (c.lotId === l.id ? ' selected' : '') + '>' + esc(sup ? sup.name : 'مخزون المحل') + ' — متاح ' + (l.qtyRemaining - (l.reserved || 0)) + '</option>'; }).join('') + '</select>'
        : lots.length === 1 ? '<div class="small muted">المصدر: ' + esc((supplierById(S, lots[0].supplierId) || {}).name || 'مخزون المحل') + '</div>' : '') +
        '</div>' +
        '<input type="number" min="1" value="' + c.qty + '" data-cart-qty="' + i + '" title="الكمية">' +
        '<input type="number" min="0" step="0.01" value="' + c.price + '" data-cart-price="' + i + '" title="السعر">' +
        '<button class="btn danger small" data-cart-del="' + i + '">✕</button></div>';
    }).join('') : '<div class="empty">السلة فارغة — اضغط على صنف لإضافته</div>') + '</div>' +
    '<div class="grid g3" style="margin-top:12px">' +
    field('خصم', 'posDiscount', filters.discount || 0, 'number', 'min="0" step="0.01"') +
    selectField('نوع الخصم', 'posDiscountType', [['amount','مبلغ'],['percent','نسبة %']], filters.discountType || 'amount') +
    field('المدفوع', 'posPaid', filters.paid || '', 'number', 'min="0" step="0.01"') +
    '</div>' +
    '<div class="totals"><div><span>المجموع</span><span class="money">' + money(cartTotals.subtotal) + '</span></div>' +
    '<div><span>الخصم</span><span class="money">- ' + money(cartTotals.discountAmount) + '</span></div>' +
    (cartTotals.tax ? '<div><span>ضريبة</span><span class="money">' + money(cartTotals.tax) + '</span></div>' : '') +
    '<div class="grand"><span>الإجمالي</span><span class="money">' + money(cartTotals.total) + '</span></div>' +
    '<div><span>' + (paid >= cartTotals.total ? 'الباقي للعميل' : 'المتبقي على العميل') + '</span><span class="money ' + (paid >= cartTotals.total ? 'pos' : 'neg') + '">' + money(Math.abs(paid - cartTotals.total)) + '</span></div></div>' +
    '<div class="row" style="margin-top:14px"><button class="btn green" data-act="pos-save" style="flex:1">💾 حفظ الفاتورة</button>' +
    '<button class="btn" data-act="pos-save-print" style="flex:1">🖨 حفظ وطباعة</button></div>' +
    '<div class="row" style="margin-top:9px"><button class="btn ghost small" data-act="pos-hold">⏸ تعليق</button>' +
    '<button class="btn ghost small" data-act="pos-clear">مسح السلة</button>' +
    (S.heldInvoices.length ? '<button class="btn amber small" data-act="pos-held">استعادة معلّقة (' + S.heldInvoices.length + ')</button>' : '') +
    '</div></div></div>';
  const search = $('#pos-search');
  search.oninput = () => { filters.q = search.value; const v = search.value; render(); const s2 = $('#pos-search'); s2.focus(); s2.setSelectionRange(v.length, v.length); };
  search.onkeydown = (e) => {
    if (e.key === 'Enter') {
      const hit = S.products.find((p) => !p.deletedAt && (p.sku || '').toLowerCase() === search.value.trim().toLowerCase());
      if (hit) { addToCart(hit.id); filters.q = ''; render(); }
    }
  };
  $$('[data-cat]').forEach((b) => b.onclick = () => { posCategory = b.dataset.cat; render(); });
  $$('[data-add]').forEach((b) => b.onclick = () => { addToCart(b.dataset.add); render(); });
  $$('[data-cart-qty]').forEach((i) => i.onchange = () => { cart[+i.dataset.cartQty].qty = Math.max(1, Number(i.value) || 1); render(); });
  $$('[data-cart-price]').forEach((i) => i.onchange = () => { cart[+i.dataset.cartPrice].price = Math.max(0, Number(i.value) || 0); render(); });
  $$('[data-cart-lot]').forEach((s) => s.onchange = () => { cart[+s.dataset.cartLot].lotId = s.value || null; render(); });
  $$('[data-cart-del]').forEach((b) => b.onclick = () => { cart.splice(+b.dataset.cartDel, 1); render(); });
  const bind = (name, key, num) => { const el = $('[name=' + name + ']'); if (el) el.onchange = () => { filters[key] = num ? Number(el.value) : el.value; render(); }; };
  bind('posCustomer', 'customerId'); bind('posCustomerName', 'customerName');
  bind('posCustomerPhone', 'customerPhone'); bind('posMethod', 'method');
  bind('posDiscount', 'discount', true); bind('posDiscountType', 'discountType'); bind('posPaid', 'paid', true);
}
function addToCart(productId) {
  const p = productById(S, productId);
  if (!p) return;
  const existing = cart.find((c) => c.productId === productId && !c.lotId);
  if (existing) existing.qty++;
  else cart.push({ productId, qty: 1, price: p.salePrice, lotId: null });
}
function savePOS(print) {
  try {
    const cust = filters.customerId ? customerById(S, filters.customerId) : null;
    const inv = createInvoice(S, currentUser, {
      customerId: filters.customerId || null,
      customerName: cust ? cust.name : (filters.customerName || 'عميل نقدي'),
      customerPhone: cust ? cust.phone : (filters.customerPhone || ''),
      lines: cart.map((c) => ({ productId: c.productId, qty: c.qty, price: c.price, lotId: c.lotId })),
      discount: filters.discount || 0, discountType: filters.discountType || 'amount',
      paid: filters.paid || 0, paymentMethod: filters.method || 'cash'
    });
    cart = []; filters = {};
    save(); render();
    toast('تم حفظ فاتورة ' + inv.number + ' — وخُصمت الكمية من المخزون ومن دفعة المورد');
    if (print) printHTML('فاتورة', invoicePrintHTML(inv));
  } catch (e) { toast(e.message, true); }
}

/* ---------- محرر بنود ---------- */
function lineEditorHTML(kind) {
  const products = S.products.filter((p) => !p.deletedAt && p.type === 'product');
  const opts = products.map((p) => '<option value="' + p.id + '">' + esc(p.name) + ' (متاح ' + availableQty(S, p.id) + ')</option>').join('');
  const priceLabel = kind === 'po' ? 'تكلفة الوحدة' : 'سعر البيع';
  return '<div class="line-editor"><strong>البنود</strong><div id="lines"></div>' +
    '<button type="button" class="btn ghost small" id="add-line">+ إضافة بند</button>' +
    '<template id="line-tpl"><div class="line-row">' +
    '<div class="field"><label>الصنف</label><select class="l-product">' + opts + '</select></div>' +
    '<div class="field"><label>الكمية</label><input class="l-qty" type="number" min="1" value="1"></div>' +
    '<div class="field"><label>' + priceLabel + '</label><input class="l-price" type="number" min="0" step="0.01" value="0"></div>' +
    '<button type="button" class="btn danger small l-del">✕</button></div></template></div>';
}
function wireLineEditor(form, kind) {
  const linesBox = $('#lines', form);
  const addRow = () => {
    const tpl = $('#line-tpl', form);
    linesBox.appendChild(tpl.content.cloneNode(true));
    const row = linesBox.lastElementChild;
    const sel = $('.l-product', row), price = $('.l-price', row);
    const syncPrice = () => { const p = productById(S, sel.value); if (p) price.value = kind === 'po' ? p.costPrice : p.salePrice; };
    sel.onchange = syncPrice; syncPrice();
    $('.l-del', row).onclick = () => row.remove();
  };
  $('#add-line', form).onclick = addRow;
  addRow();
}
function readLines(form) {
  return $$('.line-row', form).map((row) => ({
    productId: $('.l-product', row).value,
    qty: Number($('.l-qty', row).value),
    price: Number($('.l-price', row).value),
    unitCost: Number($('.l-price', row).value)
  })).filter((l) => l.productId && l.qty > 0);
}

/* ---------- أوامر الشراء ---------- */
function viewPurchaseOrders(root) {
  const list = S.purchaseOrders.slice().reverse();
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-po">🛒 أمر شراء جديد</button>' +
    '<span class="muted small">الاستلام يزيد المخزون بدفعات مرتبطة بالمورد، والبيع يخصم منها تلقائيًا</span></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>رقم</th><th>المورد</th><th>الاتفاق</th><th>بنود</th><th>إجمالي</th><th>مدفوع</th><th>حالة</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((po) => { const sup = supplierById(S, po.supplierId); return '<tr><td>' + po.number + '<br><small class="muted">' + po.date + '</small></td>' +
        '<td>' + esc(sup ? sup.name : '—') + '</td><td>' + (po.agreement === 'consignment' ? '<span class="pill amber">أمانة</span>' : '<span class="pill blue">شراء مباشر</span>') + '</td>' +
        '<td>' + po.lines.map((l) => esc(l.name) + ' ' + l.qtyReceived + '/' + l.qtyOrdered).join('<br>') + '</td>' +
        '<td class="money">' + money(po.total) + '</td><td class="money">' + money(po.paid) + '</td><td>' + pill(po.status) + '</td>' +
        '<td><div class="row">' +
        (['sent','partial','draft'].includes(po.status) ? '<button class="btn green small" data-act="receive-po" data-id="' + po.id + '">استلام</button>' : '') +
        (po.status !== 'cancelled' && !po.lines.some((l) => l.qtyReceived > 0) ? '<button class="btn danger small" data-act="cancel-po" data-id="' + po.id + '">إلغاء</button>' : '') +
        '</div></td></tr>'; }).join('') + '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">🛒</div>لا أوامر شراء بعد</div>');
}
function newPurchaseOrder() {
  if (!S.suppliers.some((s) => !s.deletedAt)) { toast('أضف محلًا موردًا أولًا من قسم المحلات الموردة', true); view = 'suppliers'; render(); return; }
  if (!S.products.some((p) => !p.deletedAt && p.type === 'product')) { toast('أضف صنفًا في المخزون أولًا', true); return; }
  openModal('أمر شراء جديد',
    '<div class="grid g2">' +
    selectField('المحل المورد', 'supplierId', S.suppliers.filter((s) => !s.deletedAt).map((s) => [s.id, s.name])) +
    selectField('نوع الاتفاق', 'agreement', [['direct','شراء مباشر — المستحق عند الاستلام'],['consignment','أمانة — المستحق عند البيع']]) +
    field('ميعاد متوقع', 'expectedDate', '', 'date') +
    field('خصم على الأمر', 'discount', 0, 'number', 'min="0" step="0.01"') +
    '</div>' + lineEditorHTML('po') + field('ملاحظة', 'note'),
    async (d, form) => {
      const po = createPurchaseOrder(S, currentUser, { supplierId: d.supplierId, agreement: d.agreement,
        expectedDate: d.expectedDate, discount: Number(d.discount), note: d.note, lines: readLines(form) });
      toast('تم إنشاء أمر شراء ' + po.number);
    }, { wide: true, submitText: 'إنشاء أمر الشراء', onOpen: (f) => wireLineEditor(f, 'po') });
}
function receivePO(poId) {
  const po = S.purchaseOrders.find((p) => p.id === poId);
  const sup = supplierById(S, po.supplierId);
  openModal('استلام أمر شراء ' + po.number + ' — ' + (sup ? sup.name : ''),
    po.lines.map((l, i) => '<div class="line-row" style="grid-template-columns:2fr 110px 110px">' +
      '<div><strong>' + esc(l.name) + '</strong><div class="small muted">مطلوب ' + l.qtyOrdered + ' · مستلم ' + l.qtyReceived + ' · تكلفة ' + money(l.unitCost) + '</div></div>' +
      '<div class="field"><label>كمية الاستلام الآن</label><input name="recv_' + i + '" type="number" min="0" max="' + (l.qtyOrdered - l.qtyReceived) + '" value="' + (l.qtyOrdered - l.qtyReceived) + '"></div>' +
      '<div class="field"><label>المتبقي بعدها</label><input disabled value="' + (l.qtyOrdered - l.qtyReceived) + '"></div></div>').join('') +
    field('مدفوع الآن للمورد', 'paidNow', 0, 'number', 'min="0" step="0.01"'),
    async (d) => {
      const receipts = po.lines.map((l, i) => ({ lineIndex: i, qty: Number(d['recv_' + i] || 0) }));
      receivePurchaseOrder(S, currentUser, poId, receipts, Number(d.paidNow || 0));
      toast('تم الاستلام وزاد المخزون بدفعة مرتبطة بالمورد');
    }, { wide: true, submitText: 'تأكيد الاستلام' });
}

/* ---------- أوامر البيع ---------- */
function viewSalesOrders(root) {
  const list = S.salesOrders.slice().reverse();
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-so">📋 أمر بيع جديد</button>' +
    '<span class="muted small">الحجز يقلل المتاح، والتسليم يخصم الكمية من المخزون ومن دفعة المورد تلقائيًا</span></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>رقم</th><th>عميل</th><th>بنود</th><th>إجمالي</th><th>عربون</th><th>تسليم</th><th>حالة</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((so) => '<tr><td>' + so.number + '<br><small class="muted">' + so.date + '</small></td>' +
        '<td>' + esc(so.customerName) + (so.customerPhone ? '<br><small class="muted">' + esc(so.customerPhone) + '</small>' : '') + '</td>' +
        '<td>' + so.lines.map((l) => esc(l.name) + ' × ' + l.qty).join('<br>') + '</td>' +
        '<td class="money">' + money(so.total) + '</td><td class="money">' + money(so.deposit) + '</td>' +
        '<td>' + esc(so.deliveryDate || '—') + '</td><td>' + pill(so.status) + (so.invoiceNumber ? '<br><small class="muted">' + so.invoiceNumber + '</small>' : '') + '</td>' +
        '<td><div class="row">' +
        (so.status === 'draft' ? '<button class="btn amber small" data-act="confirm-so" data-id="' + so.id + '">تأكيد وحجز</button>' : '') +
        (['draft','reserved'].includes(so.status) ? '<button class="btn green small" data-act="deliver-so" data-id="' + so.id + '">تسليم وفوترة</button>' +
          '<button class="btn danger small" data-act="cancel-so" data-id="' + so.id + '">إلغاء</button>' : '') +
        '</div></td></tr>').join('') + '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">📋</div>لا أوامر بيع بعد</div>');
}
function newSalesOrder() {
  if (!S.products.some((p) => !p.deletedAt)) { toast('أضف صنفًا في المخزون أولًا', true); return; }
  openModal('أمر بيع جديد',
    '<div class="grid g2">' +
    selectField('العميل', 'customerId', [['', 'عميل نقدي'], ...S.customers.filter((c) => !c.deletedAt).map((c) => [c.id, c.name])]) +
    field('اسم عميل سريع', 'customerName') + field('الهاتف', 'customerPhone', '', 'tel') +
    field('عربون', 'deposit', 0, 'number', 'min="0" step="0.01"') +
    field('ميعاد التسليم', 'deliveryDate', '', 'date') + field('ملاحظة', 'note') +
    '</div>' + lineEditorHTML('so'),
    async (d, form) => {
      const cust = d.customerId ? customerById(S, d.customerId) : null;
      const so = createSalesOrder(S, currentUser, { customerId: d.customerId || null,
        customerName: cust ? cust.name : (d.customerName || 'عميل نقدي'),
        customerPhone: cust ? cust.phone : d.customerPhone,
        deposit: Number(d.deposit), deliveryDate: d.deliveryDate, note: d.note, lines: readLines(form) });
      toast('تم إنشاء أمر بيع ' + so.number);
    }, { wide: true, submitText: 'إنشاء أمر البيع', onOpen: (f) => wireLineEditor(f, 'so') });
}
function deliverSO(soId) {
  const so = S.salesOrders.find((s) => s.id === soId);
  openModal('تسليم وفوترة أمر بيع ' + so.number,
    '<p>الإجمالي <strong>' + money(so.total) + '</strong> · العربون المدفوع ' + money(so.deposit) + '</p>' +
    '<div class="grid g2">' + field('المدفوع الآن (شامل العربون)', 'paid', so.deposit, 'number', 'min="0" step="0.01"') +
    selectField('طريقة الدفع', 'method', PAYMENT_METHODS) + '</div>' +
    '<p class="small muted">عند التسليم تُخصم الكمية تلقائيًا من المخزون ومن دفعة المورد المحجوزة.</p>',
    async (d) => {
      const inv = deliverSalesOrder(S, currentUser, soId, { paid: Number(d.paid), paymentMethod: d.method });
      toast('تم التسليم وإنشاء فاتورة ' + inv.number + ' وخُصمت الكمية من دفعة المورد');
    }, { submitText: 'تسليم وفوترة' });
}

/* ---------- المحلات الموردة ---------- */
function viewSuppliers(root) {
  const list = S.suppliers.filter((s) => !s.deletedAt);
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-supplier">🏪 محل مورد جديد</button></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>المحل / المورد</th><th>هاتف</th><th>بضاعته المتبقية عندنا</th><th>مستحق له</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((s) => { const st = supplierStatement(S, s.id);
        const units = st.items.reduce((x, i) => x + i.remaining, 0);
        return '<tr><td><strong>' + esc(s.name) + '</strong>' + (s.address ? '<br><small class="muted">' + esc(s.address) + '</small>' : '') + '</td>' +
        '<td>' + esc(s.phone || '—') + '</td><td>' + units + ' قطعة</td>' +
        '<td class="money ' + (st.balance > 0 ? 'neg' : 'pos') + '">' + money(st.balance) + '</td>' +
        '<td><div class="row"><button class="btn ghost small" data-act="supplier-stmt" data-id="' + s.id + '">كشف حساب</button>' +
        '<button class="btn green small" data-act="supplier-pay" data-id="' + s.id + '">دفع</button>' +
        '<button class="btn ghost small" data-act="edit-supplier" data-id="' + s.id + '">تعديل</button>' +
        '<button class="btn danger small" data-act="del-supplier" data-id="' + s.id + '">حذف</button></div></td></tr>'; }).join('') +
      '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">🏪</div>لا محلات موردة بعد — أضف المحلات التي تأخذ منها بضاعة وتبيعها</div>');
}
function supplierForm(sup) {
  openModal(sup ? 'تعديل مورد' : 'محل مورد جديد',
    field('اسم المحل / المورد', 'name', sup ? sup.name : '', 'text', 'required') +
    '<div class="grid g2">' + field('الهاتف', 'phone', sup ? sup.phone : '', 'tel') + field('العنوان', 'address', sup ? sup.address : '') + '</div>' +
    field('ملاحظة', 'note', sup ? sup.note : ''),
    async (d) => {
      if (sup) Object.assign(sup, d);
      else S.suppliers.push({ id: uid(), ...d, createdAt: nowISO() });
      logActivity(S, currentUser, 'الموردون', sup ? 'تعديل مورد' : 'إضافة مورد', d.name);
      toast('تم الحفظ');
    });
}
function supplierStatementModal(supId) {
  const sup = supplierById(S, supId);
  const st = supplierStatement(S, supId);
  const itemsRows = st.items.length ? st.items.map((i) =>
    '<tr><td>' + esc(i.name) + '</td><td>' + i.purchased + '</td><td>' + i.sold + '</td><td>' + i.returned + '</td><td><strong>' + i.remaining + '</strong></td></tr>').join('')
    : '<tr><td colspan="5" class="muted">لا بضاعة من هذا المورد بعد</td></tr>';
  const ledgerRows = st.ledger.slice().reverse().slice(0, 30).map((e) =>
    '<tr><td>' + e.at.slice(0, 10) + '</td><td>' + esc(e.note || e.type) + '</td><td>' + esc(e.ref) + '</td>' +
    '<td class="money ' + (e.amount > 0 ? 'neg' : 'pos') + '">' + money(e.amount) + '</td></tr>').join('');
  openModal('كشف حساب: ' + sup.name,
    '<div class="grid g3"><div class="card stat"><div class="lbl">إجمالي المستحق</div><div class="num">' + money(st.totalDue) + '</div></div>' +
    '<div class="card stat"><div class="lbl">المدفوع</div><div class="num">' + money(st.totalPaid) + '</div></div>' +
    '<div class="card stat"><div class="lbl">المتبقي له</div><div class="num">' + money(st.balance) + '</div></div></div>' +
    '<h4>بضاعته عندنا (الكمية تُخصم تلقائيًا عند كل بيع)</h4>' +
    '<div class="tblwrap"><table><thead><tr><th>الصنف</th><th>مشتراة</th><th>مباعة</th><th>مرتجعة</th><th>متبقية</th></tr></thead><tbody>' + itemsRows + '</tbody></table></div>' +
    '<h4>حركات الحساب</h4><div class="tblwrap"><table><thead><tr><th>تاريخ</th><th>بيان</th><th>مرجع</th><th>مبلغ</th></tr></thead><tbody>' +
    (ledgerRows || '<tr><td colspan="4" class="muted">لا حركات</td></tr>') + '</tbody></table></div>',
    async () => {}, { wide: true, submitText: 'إغلاق' });
}

/* ---------- الصيانة ---------- */
const TICKET_STATUSES = [['received','مستلم'],['inspection','فحص / صيانة'],['waiting_part','انتظار قطعة غيار'],['ready','جاهز للتسليم'],['delivered','تم التسليم'],['cancelled','ملغي']];
function viewMaintenance(root) {
  const q = (filters.q || '').trim();
  const st = filters.status || 'open';
  let list = S.tickets.filter((t) => !t.deletedAt &&
    (st === 'all' || (st === 'open' ? !['delivered','cancelled'].includes(t.status) : t.status === st)) &&
    (!q || t.customerName.includes(q) || t.number.includes(q) || (t.customerPhone || '').includes(q) || (t.serial || '').includes(q)));
  list = list.slice().reverse();
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-ticket">🔧 استلام جهاز</button>' +
    '<input id="flt-q" placeholder="بحث: عميل، هاتف، تذكرة، سيريال" value="' + esc(q) + '">' +
    '<select id="flt-status"><option value="open">المفتوحة</option><option value="all">الكل</option>' +
    TICKET_STATUSES.map((s) => '<option value="' + s[0] + '"' + (st === s[0] ? ' selected' : '') + '>' + s[1] + '</option>').join('') + '</select></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>تذكرة</th><th>عميل</th><th>جهاز</th><th>عطل</th><th>حالة</th><th>تكلفة / عربون</th><th>تسليم متوقع</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((t) => '<tr><td>' + t.number + '<br><small class="muted">' + t.date + '</small></td>' +
        '<td>' + esc(t.customerName) + '<br><small class="muted">' + esc(t.customerPhone || '') + '</small></td>' +
        '<td>' + esc(t.device) + ' ' + esc(t.model) + (t.serial ? '<br><small class="muted">S/N ' + esc(t.serial) + '</small>' : '') + '</td>' +
        '<td>' + esc(t.fault) + '</td><td>' + pill(t.status === 'received' ? 'received_ticket' : t.status) + '</td>' +
        '<td class="money">' + money(t.actualCost || t.estimatedCost) + '<br><small class="muted">عربون ' + money(t.deposit) + '</small></td>' +
        '<td>' + esc(t.deliveryDate || '—') + '</td>' +
        '<td><div class="row"><button class="btn ghost small" data-act="edit-ticket" data-id="' + t.id + '">فتح</button>' +
        (t.customerPhone ? '<a class="btn ghost small" target="_blank" href="https://wa.me/' + t.customerPhone.replace(/[^0-9]/g, '').replace(/^0/, '20') + '?text=' + encodeURIComponent('أهلًا ' + t.customerName + '، بخصوص جهازك ' + t.device + ' (تذكرة ' + t.number + ')') + '">واتساب</a>' : '') +
        '<button class="btn ghost small" data-act="print-ticket" data-id="' + t.id + '">إيصال</button>' +
        (!['delivered','cancelled'].includes(t.status) ? '<button class="btn green small" data-act="invoice-ticket" data-id="' + t.id + '">فوترة</button>' : '') +
        '</div></td></tr>').join('') + '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">🔧</div>لا تذاكر مطابقة</div>');
  $('#flt-q').oninput = (e) => { filters.q = e.target.value; page = 1; const v = e.target.value; render(); const i = $('#flt-q'); i.focus(); i.setSelectionRange(v.length, v.length); };
  $('#flt-status').onchange = (e) => { filters.status = e.target.value; page = 1; render(); };
}
function ticketForm(ticket) {
  const t = ticket || {};
  openModal(ticket ? 'تذكرة صيانة ' + t.number : 'استلام جهاز صيانة',
    '<div class="grid g2">' +
    field('اسم العميل', 'customerName', t.customerName, 'text', 'required') +
    field('هاتف العميل', 'customerPhone', t.customerPhone, 'tel') +
    field('الجهاز', 'device', t.device, 'text', 'required placeholder="لابتوب / ماك بوك..."') +
    field('الموديل', 'model', t.model) +
    field('الرقم التسلسلي', 'serial', t.serial) +
    field('إكسسوارات مستلمة', 'accessories', t.accessories, 'text', 'placeholder="شاحن، شنطة، ماوس..."') +
    '</div>' +
    '<div class="field"><label>العطل</label><textarea name="fault" rows="2">' + esc(t.fault || '') + '</textarea></div>' +
    '<div class="grid g3">' +
    field('تكلفة تقديرية', 'estimatedCost', t.estimatedCost || 0, 'number', 'min="0" step="0.01"') +
    field('تكلفة فعلية', 'actualCost', t.actualCost || 0, 'number', 'min="0" step="0.01"') +
    field('عربون', 'deposit', t.deposit || 0, 'number', 'min="0" step="0.01"') +
    field('ميعاد تسليم متوقع', 'deliveryDate', t.deliveryDate, 'date') +
    selectField('الحالة', 'status', TICKET_STATUSES, t.status || 'received') +
    field('الضمان', 'warranty', t.warranty, 'text', 'placeholder="مثال: 3 شهور على قطعة الغيار"') +
    '</div>' +
    '<div class="field"><label>ملاحظات الفني</label><textarea name="technicianNotes" rows="2">' + esc(t.technicianNotes || '') + '</textarea></div>',
    async (d) => {
      const nums = { estimatedCost: Number(d.estimatedCost), actualCost: Number(d.actualCost), deposit: Number(d.deposit) };
      if (ticket) { Object.assign(ticket, d, nums); logActivity(S, currentUser, 'الصيانة', 'تعديل تذكرة', ticket.number); }
      else {
        const nt = { id: uid(), number: nextNumber(S, 'ticket'), date: todayStr(), at: nowISO(),
          customerId: null, ...d, ...nums, parts: [] };
        S.tickets.push(nt);
        logActivity(S, currentUser, 'الصيانة', 'استلام جهاز', nt.number + ' — ' + nt.customerName);
        toast('تم استلام الجهاز بتذكرة ' + nt.number);
      }
    }, { wide: true });
}
function invoiceTicket(ticketId) {
  const t = S.tickets.find((x) => x.id === ticketId);
  const amount = t.actualCost || t.estimatedCost || 0;
  const warn = (t.status !== 'ready' ? '⚠ التذكرة ليست «جاهزة للتسليم» بعد. ' : '') +
    (amount <= 0 ? '⚠ التكلفة صفر. ' : '');
  openModal('فوترة تذكرة ' + t.number,
    (warn ? '<div class="alert amber">' + warn + 'يمكنك المتابعة إن كان هذا مقصودًا.</div>' : '') +
    '<div class="grid g2">' + field('قيمة الصيانة', 'amount', amount, 'number', 'min="0" step="0.01"') +
    field('المدفوع (شامل العربون ' + money(t.deposit) + ')', 'paid', t.deposit, 'number', 'min="0" step="0.01"') +
    selectField('طريقة الدفع', 'method', PAYMENT_METHODS) + '</div>',
    async (d) => {
      let svc = S.products.find((p) => p.sku === 'SVC-REPAIR' && !p.deletedAt);
      if (!svc) {
        svc = { id: uid(), sku: 'SVC-REPAIR', name: 'خدمة صيانة', category: 'خدمات', type: 'service',
          salePrice: 0, costPrice: 0, lowStock: 0, location: '', createdAt: nowISO() };
        S.products.push(svc);
      }
      const inv = createInvoice(S, currentUser, { customerId: t.customerId, customerName: t.customerName,
        customerPhone: t.customerPhone,
        lines: [{ productId: svc.id, qty: 1, price: Number(d.amount) }],
        paid: Number(d.paid), paymentMethod: d.method, source: 'ticket', sourceRef: t.number,
        note: 'صيانة ' + t.device + ' ' + t.model });
      t.status = 'delivered'; t.invoiceNumber = inv.number;
      toast('تمت فوترة التذكرة بفاتورة ' + inv.number);
    }, { submitText: 'فوترة وتسليم' });
}

/* ---------- المخزون ---------- */
function viewInventory(root) {
  const q = (filters.q || '').trim();
  const type = filters.type || 'all';
  let list = S.products.filter((p) => !p.deletedAt &&
    (type === 'all' || p.type === type) &&
    (!q || p.name.includes(q) || (p.sku || '').toLowerCase().includes(q.toLowerCase()) || p.category.includes(q)));
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-product">📦 صنف جديد</button>' +
    '<input id="flt-q" placeholder="بحث بالاسم أو الباركود أو التصنيف" value="' + esc(q) + '">' +
    '<select id="flt-type"><option value="all">منتجات وخدمات</option><option value="product"' + (type === 'product' ? ' selected' : '') + '>منتجات</option><option value="service"' + (type === 'service' ? ' selected' : '') + '>خدمات</option></select>' +
    '<button class="btn amber" data-act="stock-count">🧮 جرد المخزون</button>' +
    '<button class="btn ghost" data-act="print-labels">🏷 ملصقات باركود</button></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>الصنف</th><th>تصنيف</th><th>سعر التكلفة</th><th>سعر البيع</th><th>الكمية المتاحة</th><th>دفعات الموردين</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((p) => { const avail = availableQty(S, p.id); const lots = lotsOf(S, p.id);
        return '<tr><td><div class="prodcell">' + productThumb(p) + '<div><strong>' + esc(p.name) + '</strong><br><small class="muted">' + esc(p.sku) + (p.location ? ' · ' + esc(p.location) : '') + '</small></div></div></td>' +
        '<td>' + esc(p.category) + (p.type === 'service' ? ' <span class="pill blue">خدمة</span>' : '') + '</td>' +
        '<td class="money cost">' + money(p.costPrice) + '</td>' +
        '<td class="money sale">' + money(p.salePrice) + '</td>' +
        '<td>' + (p.type === 'service' ? '<span class="pill blue">خدمة</span>' : '<span class="qty-pill ' + (avail <= (p.lowStock || 0) ? 'low' : 'ok') + '">' + avail + '</span>' +
          (reservedQty(S, p.id) ? '<br><small class="warn">محجوز ' + reservedQty(S, p.id) + '</small>' : '')) + '</td>' +
        '<td class="small">' + (lots.length ? lots.map((l) => { const sup = supplierById(S, l.supplierId);
          return esc(sup ? sup.name : 'مخزون المحل') + ': ' + l.qtyRemaining + ' × ' + money(l.unitCost) + (l.agreement === 'consignment' ? ' (أمانة)' : ''); }).join('<br>') : '<span class="muted">—</span>') + '</td>' +
        '<td><div class="row"><button class="btn ghost small" data-act="edit-product" data-id="' + p.id + '">تعديل</button>' +
        (p.type === 'product' ? '<button class="btn ghost small" data-act="adjust-stock" data-id="' + p.id + '">جرد</button>' : '') +
        '<button class="btn danger small" data-act="del-product" data-id="' + p.id + '">حذف</button></div></td></tr>'; }).join('') +
      '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">📦</div>لا أصناف بعد</div>');
  $('#flt-q').oninput = (e) => { filters.q = e.target.value; page = 1; const v = e.target.value; render(); const i = $('#flt-q'); i.focus(); i.setSelectionRange(v.length, v.length); };
  $('#flt-type').onchange = (e) => { filters.type = e.target.value; page = 1; render(); };
}
function productThumb(p, cls) {
  if (p && p.image) return '<img class="' + (cls || 'thumb') + '" src="' + p.image + '" alt="">';
  return '<span class="' + (cls || 'thumb') + ' thumb-empty">📦</span>';
}
function compressImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 320 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      let quality = 0.8;
      let dataUrl = canvas.toDataURL('image/jpeg', quality);
      while (dataUrl.length > 150 * 1024 && quality > 0.35) {
        quality -= 0.15;
        dataUrl = canvas.toDataURL('image/jpeg', quality);
      }
      if (dataUrl.length > 150 * 1024) reject(new Error('الصورة كبيرة حتى بعد الضغط — جرّب صورة أصغر'));
      else resolve(dataUrl);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('تعذر قراءة الصورة')); };
    img.src = url;
  });
}
function productForm(product) {
  const p = product || {};
  let pendingImage = p.image || null;
  openModal(product ? 'تعديل صنف' : 'صنف جديد',
    field('اسم الصنف', 'name', p.name, 'text', 'required') +
    '<div class="grid g2">' +
    field('باركود / SKU', 'sku', p.sku, 'text', 'placeholder="اتركه فارغًا للتوليد التلقائي"') +
    selectField('النوع', 'type', [['product','منتج بمخزون'],['service','خدمة بلا مخزون']], p.type || 'product') +
    field('التصنيف', 'category', p.category || '', 'text', 'list="cats" placeholder="لابتوب، شواحن، رامات..."') +
    field('مكان التخزين', 'location', p.location) +
    field('سعر البيع', 'salePrice', p.salePrice || 0, 'number', 'min="0" step="0.01"') +
    field('سعر التكلفة', 'costPrice', p.costPrice || 0, 'number', 'min="0" step="0.01"') +
    field('حد تنبيه النقص', 'lowStock', p.lowStock != null ? p.lowStock : 2, 'number', 'min="0"') +
    (product ? '' : field('كمية افتتاحية (مخزون المحل)', 'openingQty', 0, 'number', 'min="0"')) +
    '</div>' +
    '<div class="field"><label>صورة الصنف</label><div class="imgrow">' +
    '<span id="img-preview">' + productThumb(p, 'thumb big') + '</span>' +
    '<input type="file" id="img-file" accept="image/*">' +
    (p.image ? '<button type="button" class="btn danger small" id="img-remove">حذف الصورة</button>' : '') +
    '</div><small class="muted">الصورة بتتضغط تلقائيًا قبل الحفظ عشان المزامنة تفضل خفيفة.</small></div>' +
    '<datalist id="cats">' +
    ['لابتوب','شواحن وبطاريات','رامات وهاردات','قطع غيار','شنط وحماية','ماوس وكيبورد وسماعات','إكسسوارات','خدمات']
      .map((c) => '<option value="' + c + '">').join('') + '</datalist>',
    async (d) => {
      const sku = (d.sku || '').trim() || ('SKU-' + uid().slice(0, 6).toUpperCase());
      if (S.products.some((x) => !x.deletedAt && x.sku === sku && (!product || x.id !== product.id))) {
        throw new Error('الباركود/SKU مستخدم لصنف آخر');
      }
      const vals = { name: d.name, sku, type: d.type, category: d.category || 'أخرى', location: d.location,
        salePrice: Number(d.salePrice), costPrice: Number(d.costPrice), lowStock: Number(d.lowStock), image: pendingImage };
      if (product) Object.assign(product, vals);
      else {
        const np = { id: uid(), ...vals, createdAt: nowISO() };
        S.products.push(np);
        const qty = Number(d.openingQty || 0);
        if (qty > 0 && np.type === 'product') {
          S.lots.push({ id: uid(), productId: np.id, supplierId: null, poId: null, poNumber: 'افتتاحي',
            qtyInitial: qty, qtyRemaining: qty, reserved: 0, soldQty: 0, returnedQty: 0,
            unitCost: np.costPrice, agreement: 'direct', receivedAt: nowISO() });
        }
      }
      logActivity(S, currentUser, 'المخزون', product ? 'تعديل صنف' : 'إضافة صنف', d.name);
      toast('تم حفظ الصنف');
    }, { onOpen: (form) => {
      const fileInput = form.querySelector('#img-file');
      const preview = form.querySelector('#img-preview');
      fileInput.onchange = async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        try {
          pendingImage = await compressImageFile(file);
          preview.innerHTML = '<img class="thumb big" src="' + pendingImage + '" alt="">';
          toast('تم تجهيز الصورة — احفظ الصنف لتثبيتها');
        } catch (err) { toast(err.message, true); fileInput.value = ''; }
      };
      const removeBtn = form.querySelector('#img-remove');
      if (removeBtn) removeBtn.onclick = () => {
        pendingImage = null;
        preview.innerHTML = '<span class="thumb big thumb-empty">📦</span>';
        removeBtn.remove();
      };
    } });
}
function applyStockAdjustment(productId, actual, reason) {
  const p = productById(S, productId);
  const current = stockQty(S, productId);
  const diff = actual - current;
  if (diff === 0) return 0;
  if (diff > 0) {
    S.lots.push({ id: uid(), productId, supplierId: null, poId: null, poNumber: 'تسوية جرد',
      qtyInitial: diff, qtyRemaining: diff, reserved: 0, soldQty: 0, returnedQty: 0,
      unitCost: p.costPrice, agreement: 'direct', receivedAt: nowISO() });
  } else {
    let need = -diff;
    const lots = lotsOf(S, productId).slice().reverse();
    const available = lots.reduce((sum, l) => sum + Math.max(0, l.qtyRemaining - (l.reserved || 0)), 0);
    if (need > available) throw new Error('لا يمكن إنقاص ' + p.name + ' أكثر من المتاح غير المحجوز');
    for (const lot of lots) {
      if (need <= 0) break;
      const take = Math.min(Math.max(0, lot.qtyRemaining - (lot.reserved || 0)), need);
      lot.qtyRemaining -= take; need -= take;
    }
  }
  logActivity(S, currentUser, 'المخزون', 'تسوية جرد', p.name + ': ' + current + ' ← ' + actual + (reason ? ' — ' + reason : ''));
  return diff;
}
function adjustStock(productId) {
  const p = productById(S, productId);
  const current = stockQty(S, productId);
  openModal('جرد وتسوية: ' + p.name,
    '<p>الكمية المسجلة حاليًا: <strong>' + current + '</strong></p>' +
    field('الكمية الفعلية بعد الجرد', 'actual', current, 'number', 'min="0"') +
    field('سبب التسوية', 'reason', '', 'text', 'placeholder="جرد دوري، تالف، مفقود..."'),
    async (d) => {
      const diff = applyStockAdjustment(productId, Number(d.actual), d.reason);
      toast(diff === 0 ? 'لا فرق — الكمية مطابقة' : 'تمت التسوية');
    }, { submitText: 'تأكيد التسوية' });
}
function stockCount() {
  const products = S.products.filter((p) => !p.deletedAt && p.type === 'product');
  if (!products.length) { toast('لا منتجات للجرد', true); return; }
  const rows = products.map((p) => {
    const sys = stockQty(S, p.id);
    return '<tr><td><div class="prodcell">' + productThumb(p) + '<div><strong>' + esc(p.name) + '</strong><br><small class="muted">' + esc(p.sku) + '</small></td>' +
      '<td><span class="qty-pill ok">' + sys + '</span></td>' +
      '<td><input type="number" min="0" class="count-input" data-id="' + p.id + '" data-sys="' + sys + '" value="' + sys + '"></td>' +
      '<td class="count-diff" data-diff="' + p.id + '">0</td></tr>';
  }).join('');
  openModal('جرد المخزون',
    '<p class="muted small">اكتب الكمية الفعلية اللي عدّيتها لكل صنف. الفرق بيظهر على طول، ومفيش حاجة هتتطبق غير لما تأكد.</p>' +
    '<div class="tblwrap countwrap"><table><thead><tr><th>الصنف</th><th>كمية النظام</th><th>الكمية الفعلية</th><th>الفرق</th></tr></thead><tbody>' +
    rows + '</tbody></table></div>' +
    field('سبب الجرد', 'reason', 'جرد دوري', 'text'),
    async (d, form) => {
      const changes = Array.from(form.querySelectorAll('.count-input'))
        .map((i) => ({ id: i.dataset.id, sys: Number(i.dataset.sys), actual: Number(i.value) }))
        .filter((c) => c.actual !== c.sys);
      if (!changes.length) { toast('الجرد مطابق — لا فروق'); return; }
      const summary = changes.map((c) => {
        const p = productById(S, c.id);
        return p.name + ': ' + c.sys + ' ← ' + c.actual + ' (' + (c.actual - c.sys > 0 ? '+' : '') + (c.actual - c.sys) + ')';
      }).join('\n');
      if (!confirm('هيتم تطبيق تسويات الجرد دي:\n' + summary + '\n\nتأكيد؟')) return true;
      let applied = 0;
      for (const c of changes) { applyStockAdjustment(c.id, c.actual, d.reason || 'جرد مخزون'); applied++; }
      logActivity(S, currentUser, 'المخزون', 'جرد مخزون شامل', applied + ' صنف اتعدل');
      toast('تم تطبيق الجرد على ' + applied + ' صنف');
    }, { wide: true, submitText: 'تطبيق الجرد', onOpen: (form) => {
      form.querySelectorAll('.count-input').forEach((input) => {
        input.oninput = () => {
          const diff = Number(input.value || 0) - Number(input.dataset.sys);
          const cell = form.querySelector('[data-diff="' + input.dataset.id + '"]');
          cell.textContent = (diff > 0 ? '+' : '') + diff;
          cell.className = 'count-diff ' + (diff === 0 ? '' : diff > 0 ? 'pos' : 'neg');
        };
      });
    } });
}
/* ---------- الفواتير ---------- */
function viewInvoices(root) {
  const q = (filters.q || '').trim();
  let list = S.invoices.filter((i) =>
    (!filters.from || i.date >= filters.from) && (!filters.to || i.date <= filters.to) &&
    (!filters.method || i.paymentMethod === filters.method) &&
    (!q || i.number.includes(q) || i.customerName.includes(q) || (i.customerPhone || '').includes(q)));
  list = list.slice().reverse();
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><input id="flt-q" placeholder="بحث برقم أو عميل أو هاتف" value="' + esc(q) + '">' +
    '<input type="date" id="flt-from" value="' + esc(filters.from || '') + '"><input type="date" id="flt-to" value="' + esc(filters.to || '') + '">' +
    '<select id="flt-method"><option value="">كل طرق الدفع</option>' +
    PAYMENT_METHODS.map((m) => '<option value="' + m[0] + '"' + (filters.method === m[0] ? ' selected' : '') + '>' + m[1] + '</option>').join('') + '</select></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>رقم</th><th>عميل</th><th>بنود</th><th>إجمالي</th><th>مدفوع / متبقي</th><th>دفع</th><th>بائع</th><th>حالة</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((i) => '<tr><td>' + i.number + '<br><small class="muted">' + i.date + '</small></td>' +
        '<td>' + esc(i.customerName) + '</td><td>' + i.lines.length + '</td>' +
        '<td class="money">' + money(i.total) + '</td>' +
        '<td class="money">' + money(i.paid) + (i.balance > 0 ? '<br><small class="neg">متبقي ' + money(i.balance) + '</small>' : '') + '</td>' +
        '<td>' + payName(i.paymentMethod) + '</td><td>' + esc(i.sellerName) + '</td><td>' + pill(i.status) + '</td>' +
        '<td><div class="row"><button class="btn ghost small" data-act="invoice-detail" data-id="' + i.id + '">تفاصيل</button>' +
        '<button class="btn ghost small" data-act="print-invoice" data-id="' + i.id + '">طباعة</button>' +
        (i.status !== 'cancelled' && can(currentUser, 'invoices.return') ? '<button class="btn amber small" data-act="return-invoice" data-id="' + i.id + '">مرتجع</button>' : '') +
        '</div></td></tr>').join('') + '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">🧮</div>لا فواتير مطابقة</div>');
  $('#flt-q').oninput = (e) => { filters.q = e.target.value; page = 1; const v = e.target.value; render(); const i = $('#flt-q'); i.focus(); i.setSelectionRange(v.length, v.length); };
  $('#flt-from').onchange = (e) => { filters.from = e.target.value; page = 1; render(); };
  $('#flt-to').onchange = (e) => { filters.to = e.target.value; page = 1; render(); };
  $('#flt-method').onchange = (e) => { filters.method = e.target.value; page = 1; render(); };
}
function invoiceDetail(invId) {
  const inv = S.invoices.find((i) => i.id === invId);
  const rows = inv.lines.map((l) => {
    const src = (l.allocations || []).map((a) => {
      const sup = supplierById(S, a.supplierId);
      return (sup ? sup.name : 'مخزون المحل') + ' × ' + a.qty;
    }).join('، ');
    return '<tr><td>' + esc(l.name) + (src ? '<br><small class="muted">المصدر: ' + esc(src) + '</small>' : '') + '</td>' +
      '<td>' + l.qty + (l.returnedQty ? ' <small class="neg">(مرتجع ' + l.returnedQty + ')</small>' : '') + '</td>' +
      '<td class="money">' + money(l.price) + '</td><td class="money">' + money(l.qty * l.price) + '</td></tr>';
  }).join('');
  openModal('فاتورة ' + inv.number,
    '<p>' + esc(inv.customerName) + ' · ' + inv.date + ' · ' + payName(inv.paymentMethod) + ' · البائع: ' + esc(inv.sellerName) + '</p>' +
    '<div class="tblwrap"><table><thead><tr><th>الصنف ومصدره</th><th>كمية</th><th>سعر</th><th>إجمالي</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="totals"><div><span>المجموع</span><span>' + money(inv.subtotal) + '</span></div>' +
    '<div><span>خصم</span><span>' + money(inv.discount) + '</span></div>' +
    '<div class="grand"><span>الإجمالي</span><span>' + money(inv.total) + '</span></div>' +
    '<div><span>مدفوع / متبقي</span><span>' + money(inv.paid) + ' / ' + money(inv.balance) + '</span></div></div>',
    async () => {}, { wide: true, submitText: 'إغلاق' });
}
function returnInvoiceModal(invId) {
  const inv = S.invoices.find((i) => i.id === invId);
  openModal('مرتجع فاتورة ' + inv.number,
    '<p class="small muted">الكمية المرتجعة تعود تلقائيًا إلى نفس دفعة المورد التي خرجت منها.</p>' +
    inv.lines.map((l, i) => { const rem = l.qty - (l.returnedQty || 0);
      return '<div class="line-row" style="grid-template-columns:2fr 110px"><div><strong>' + esc(l.name) + '</strong>' +
        '<div class="small muted">مباع ' + l.qty + ' · مرتجع سابقًا ' + (l.returnedQty || 0) + ' · سعر ' + money(l.price) + '</div></div>' +
        '<div class="field"><label>كمية المرتجع</label><input name="ret_' + i + '" type="number" min="0" max="' + rem + '" value="0"></div></div>'; }).join('') +
    field('سبب المرتجع', 'reason'),
    async (d) => {
      const returns = inv.lines.map((l, i) => ({ lineIndex: i, qty: Number(d['ret_' + i] || 0) })).filter((r) => r.qty > 0);
      if (!returns.length) throw new Error('حدد كمية مرتجع واحدة على الأقل');
      returnInvoice(S, currentUser, invId, returns, d.reason);
      toast('تم المرتجع وعادت الكمية لدفعة المورد');
    }, { wide: true, submitText: 'تأكيد المرتجع' });
}

/* ---------- العملاء ---------- */
function viewCustomers(root) {
  const q = (filters.q || '').trim();
  const list = S.customers.filter((c) => !c.deletedAt && (!q || c.name.includes(q) || (c.phone || '').includes(q)));
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-customer">👥 عميل جديد</button>' +
    '<input id="flt-q" placeholder="بحث بالاسم أو الهاتف" value="' + esc(q) + '"></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>العميل</th><th>هاتف</th><th>فواتير</th><th>صيانة</th><th>رصيد مستحق</th><th>إجراءات</th></tr></thead><tbody>' +
      rows.map((c) => { const bal = customerBalance(S, c.id);
        return '<tr><td><strong>' + esc(c.name) + '</strong>' + (c.address ? '<br><small class="muted">' + esc(c.address) + '</small>' : '') + '</td>' +
        '<td>' + esc(c.phone || '—') + '</td>' +
        '<td>' + S.invoices.filter((i) => i.customerId === c.id).length + '</td>' +
        '<td>' + S.tickets.filter((t) => t.customerId === c.id || (c.phone && t.customerPhone === c.phone)).length + '</td>' +
        '<td class="money ' + (bal > 0 ? 'neg' : 'pos') + '">' + money(bal) + '</td>' +
        '<td><div class="row"><button class="btn ghost small" data-act="customer-detail" data-id="' + c.id + '">كشف</button>' +
        (bal > 0 ? '<button class="btn green small" data-act="customer-pay" data-id="' + c.id + '">تسجيل دفعة</button>' : '') +
        '<button class="btn ghost small" data-act="edit-customer" data-id="' + c.id + '">تعديل</button>' +
        '<button class="btn danger small" data-act="del-customer" data-id="' + c.id + '">حذف</button></div></td></tr>'; }).join('') +
      '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">👥</div>لا عملاء بعد</div>');
  $('#flt-q').oninput = (e) => { filters.q = e.target.value; page = 1; const v = e.target.value; render(); const i = $('#flt-q'); i.focus(); i.setSelectionRange(v.length, v.length); };
}
function customerForm(cust) {
  openModal(cust ? 'تعديل عميل' : 'عميل جديد',
    field('الاسم', 'name', cust ? cust.name : '', 'text', 'required') +
    '<div class="grid g2">' + field('الهاتف', 'phone', cust ? cust.phone : '', 'tel') + field('العنوان', 'address', cust ? cust.address : '') + '</div>' +
    field('ملاحظة', 'note', cust ? cust.note : ''),
    async (d) => {
      if (cust) Object.assign(cust, d);
      else S.customers.push({ id: uid(), ...d, createdAt: nowISO() });
      logActivity(S, currentUser, 'العملاء', cust ? 'تعديل عميل' : 'إضافة عميل', d.name);
      toast('تم الحفظ');
    });
}
function customerDetail(custId) {
  const c = customerById(S, custId);
  const invs = S.invoices.filter((i) => i.customerId === c.id);
  const tickets = S.tickets.filter((t) => t.customerId === c.id || (c.phone && t.customerPhone === c.phone));
  openModal('كشف عميل: ' + c.name,
    '<p>الهاتف: ' + esc(c.phone || '—') + ' · الرصيد المستحق: <strong>' + money(customerBalance(S, c.id)) + '</strong></p>' +
    '<h4>الفواتير</h4>' + (invs.length ? '<div class="tblwrap"><table><thead><tr><th>رقم</th><th>تاريخ</th><th>إجمالي</th><th>متبقي</th><th>حالة</th></tr></thead><tbody>' +
      invs.slice().reverse().map((i) => '<tr><td>' + i.number + '</td><td>' + i.date + '</td><td class="money">' + money(i.total) + '</td><td class="money">' + money(i.balance) + '</td><td>' + pill(i.status) + '</td></tr>').join('') + '</tbody></table></div>' : '<p class="muted">لا فواتير</p>') +
    '<h4>الصيانة</h4>' + (tickets.length ? '<div class="tblwrap"><table><thead><tr><th>تذكرة</th><th>جهاز</th><th>حالة</th></tr></thead><tbody>' +
      tickets.slice().reverse().map((t) => '<tr><td>' + t.number + '</td><td>' + esc(t.device) + ' ' + esc(t.model) + '</td><td>' + pill(t.status === 'received' ? 'received_ticket' : t.status) + '</td></tr>').join('') + '</tbody></table></div>' : '<p class="muted">لا تذاكر صيانة</p>'),
    async () => {}, { wide: true, submitText: 'إغلاق' });
}

/* ---------- مصروفات وخزنة وورديات ---------- */
function viewExpenses(root) {
  const openShift = S.shifts.find((s) => !s.closedAt);
  const list = S.expenses.filter((e) => !e.deletedAt).slice().reverse();
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="grid g3">' +
    '<div class="card stat"><div class="lbl">رصيد الخزنة (كاش)</div><div class="num">' + money(cashBalance(S)) + '</div></div>' +
    '<div class="card stat"><div class="lbl">مصروفات الشهر</div><div class="num">' + money(S.expenses.filter((e) => !e.deletedAt && e.date.slice(0, 7) === todayStr().slice(0, 7)).reduce((s, e) => s + e.amount, 0)) + '</div></div>' +
    '<div class="card"><h3>الوردية</h3>' + (openShift
      ? '<p>مفتوحة منذ ' + openShift.openedAt.slice(0, 16).replace('T', ' ') + ' بواسطة ' + esc(openShift.openedBy) + '<br>نقدية الفتح: ' + money(openShift.openingCash) + '</p><button class="btn amber" data-act="close-shift">إغلاق الوردية</button>'
      : '<p class="muted">لا وردية مفتوحة</p><button class="btn green" data-act="open-shift">فتح وردية</button>') + '</div></div>' +
    '<div class="toolbar" style="margin-top:16px"><button class="btn" data-act="new-expense">💸 مصروف جديد</button></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>تاريخ</th><th>بيان</th><th>تصنيف</th><th>مبلغ</th><th>طريقة</th><th></th></tr></thead><tbody>' +
      rows.map((e) => '<tr><td>' + e.date + '</td><td>' + esc(e.title) + '</td><td>' + esc(e.category) + '</td>' +
        '<td class="money">' + money(e.amount) + '</td><td>' + payName(e.method) + '</td>' +
        '<td><button class="btn danger small" data-act="del-expense" data-id="' + e.id + '">حذف</button></td></tr>').join('') +
      '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty"><div class="big">💸</div>لا مصروفات مسجلة</div>') +
    (S.shifts.length ? '<div class="card" style="margin-top:16px"><h3>الورديات السابقة</h3><div class="tblwrap"><table><thead><tr><th>فتح</th><th>إغلاق</th><th>متوقع</th><th>فعلي</th><th>فرق</th></tr></thead><tbody>' +
      S.shifts.slice().reverse().slice(0, 10).map((s) => '<tr><td>' + s.openedAt.slice(0, 16).replace('T', ' ') + '</td><td>' + (s.closedAt ? s.closedAt.slice(0, 16).replace('T', ' ') : 'مفتوحة') + '</td>' +
        '<td class="money">' + money(s.expectedCash || 0) + '</td><td class="money">' + money(s.actualCash || 0) + '</td>' +
        '<td class="money ' + ((s.difference || 0) < 0 ? 'neg' : 'pos') + '">' + money(s.difference || 0) + '</td></tr>').join('') +
      '</tbody></table></div></div>' : '');
}

/* ---------- تقارير ---------- */
function viewReports(root) {
  const from = filters.from || todayStr().slice(0, 8) + '01';
  const to = filters.to || todayStr();
  const rep = salesReport(S, from, to);
  const table = (title, obj, cols) => '<div class="card"><h3>' + title + '</h3>' +
    (Object.keys(obj).length ? '<div class="tblwrap"><table><thead><tr>' + cols.map((c) => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>' +
      Object.entries(obj).map(([k, v]) => '<tr><td>' + esc(k) + '</td>' +
        (typeof v === 'object' ? Object.values(v).map((x) => '<td class="money">' + (typeof x === 'number' && x > 100 ? money(x) : x) + '</td>').join('')
          : '<td class="money">' + money(v) + '</td>') + '</tr>').join('') + '</tbody></table></div>'
      : '<p class="muted">لا بيانات في الفترة</p>') + '</div>';
  root.innerHTML = '<div class="toolbar"><label>من</label><input type="date" id="rep-from" value="' + from + '">' +
    '<label>إلى</label><input type="date" id="rep-to" value="' + to + '">' +
    '<button class="btn ghost" data-act="export-report-csv">⬇ تصدير CSV</button>' +
    '<button class="btn ghost" data-act="print-blank">🖨 نموذج كشف فاضي</button></div>' +
    '<div class="grid g4">' +
    '<div class="card stat"><div class="lbl">المبيعات</div><div class="num">' + money(rep.totalSales) + '</div><div class="hint">' + rep.invoicesCount + ' فاتورة</div></div>' +
    '<div class="card stat"><div class="lbl">الربح الإجمالي</div><div class="num">' + money(rep.grossProfit) + '</div></div>' +
    '<div class="card stat"><div class="lbl">المصروفات</div><div class="num">' + money(rep.expenses) + '</div></div>' +
    '<div class="card stat"><div class="lbl">صافي الربح التقديري</div><div class="num">' + money(rep.netProfit) + '</div></div></div>' +
    '<div class="grid g2" style="margin-top:16px">' +
    table('حسب طريقة الدفع', rep.byMethod, ['طريقة', 'مبلغ']) +
    table('حسب البائع', rep.bySeller, ['بائع', 'مبلغ']) +
    table('حسب الصنف', rep.byProduct, ['صنف', 'كمية', 'إيراد', 'ربح']) +
    table('حسب المورد (كمية مباعة من بضاعته)', rep.bySupplier, ['مورد', 'كمية', 'تكلفة']) +
    '</div>';
  $('#rep-from').onchange = (e) => { filters.from = e.target.value; render(); };
  $('#rep-to').onchange = (e) => { filters.to = e.target.value; render(); };
}

/* ---------- موظفون ---------- */
function viewEmployees(root) {
  root.innerHTML = '<div class="toolbar"><button class="btn" data-act="new-employee">🧑‍💼 موظف جديد</button>' +
    '<span class="muted small">الموظف الجديد يبدأ بأقل صلاحية (بائع) حتى تغيّرها بنفسك</span></div>' +
    '<div class="card tblwrap"><table><thead><tr><th>الاسم</th><th>اسم المستخدم</th><th>الدور</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>' +
    S.users.map((u) => '<tr><td><strong>' + esc(u.name) + '</strong></td><td>' + esc(u.username) + '</td>' +
      '<td>' + ROLES[u.role] + '</td>' +
      '<td>' + (u.needsPassword ? '<span class="pill amber">بانتظار تعيين كلمة سر</span>' : u.active ? '<span class="pill green">مفعّل</span>' : '<span class="pill red">معطّل</span>') + '</td>' +
      '<td><div class="row"><button class="btn ghost small" data-act="edit-employee" data-id="' + u.id + '">تعديل / كلمة سر</button>' +
      (u.id !== currentUser.id ? '<button class="btn ' + (u.active ? 'danger' : 'green') + ' small" data-act="toggle-employee" data-id="' + u.id + '">' + (u.active ? 'تعطيل' : 'تفعيل') + '</button>' : '') +
      '</div></td></tr>').join('') + '</tbody></table></div>';
}
function employeeForm(user) {
  const initialRole = user ? user.role : 'seller';
  const initialPerms = user && Array.isArray(user.permissions) ? user.permissions : (PERMISSIONS[initialRole] || []);
  const permBoxes = '<div class="field"><label>الصلاحيات (اختر ما يقدر يعمله بالظبط)</label>' +
    '<div class="permgrid">' + PERMISSION_LABELS.map(([key, label]) =>
      '<label class="permitem"><input type="checkbox" name="perm" value="' + key + '"' +
      (initialPerms.includes('*') || initialPerms.some((p) => p === key || p.startsWith(key + '.') || key.startsWith(p + '.')) ? ' checked' : '') + '> ' + label + '</label>').join('') +
    '</div><small class="muted">تغيير الدور يعبّي الصلاحيات الافتراضية للدور، وتقدر تعدّلها بعدها. المدير له كل الصلاحيات دائمًا.</small></div>';
  openModal(user ? 'تعديل موظف: ' + user.name : 'موظف جديد',
    field('الاسم', 'name', user ? user.name : '', 'text', 'required') +
    '<div class="grid g2">' + field('اسم المستخدم', 'username', user ? user.username : '', 'text', 'required') +
    selectField('الدور', 'role', Object.entries(ROLES), initialRole) + '</div>' +
    permBoxes +
    '<div class="field"><label>' + (user ? 'كلمة سر جديدة (اتركها فارغة للإبقاء)' : 'كلمة السر') + '</label>' +
    '<input name="password" type="password" ' + (user && !user.needsPassword ? '' : 'required') + ' minlength="6"></div>',
    async (d, form) => {
      if (S.users.some((u) => u.username === d.username && (!user || u.id !== user.id))) throw new Error('اسم المستخدم مستخدم');
      const chosen = Array.from(form.querySelectorAll('input[name=perm]:checked')).map((i) => i.value);
      const roleDefaults = PERMISSIONS[d.role] || [];
      const isDefault = chosen.length === roleDefaults.length && chosen.every((p) => roleDefaults.includes(p));
      if (user) {
        user.name = d.name; user.username = d.username; user.role = d.role;
        if (d.role === 'manager' || isDefault) delete user.permissions; else user.permissions = chosen;
        if (d.password) { await setUserPassword(user, d.password); user.active = true; }
        logActivity(S, currentUser, 'الموظفون', 'تعديل موظف', d.name + ' — صلاحيات: ' + (d.role === 'manager' ? 'الكل' : chosen.length));
      } else {
        const nu = { id: uid(), name: d.name, username: d.username, role: d.role, active: true, createdAt: nowISO() };
        if (d.role !== 'manager' && !isDefault) nu.permissions = chosen;
        await setUserPassword(nu, d.password);
        S.users.push(nu);
        logActivity(S, currentUser, 'الموظفون', 'إضافة موظف', d.name + ' — ' + ROLES[d.role]);
      }
      toast('تم الحفظ');
    }, { wide: true, onOpen: (form) => {
      const roleSel = form.querySelector('select[name=role]');
      roleSel.onchange = () => {
        const defaults = PERMISSIONS[roleSel.value] || [];
        form.querySelectorAll('input[name=perm]').forEach((box) => {
          box.checked = defaults.includes('*') || defaults.some((p) => p === box.value || p.startsWith(box.value + '.') || box.value.startsWith(p + '.'));
        });
      };
    } });
}
/* ---------- سجل النشاط ---------- */
function viewActivity(root) {
  const q = (filters.q || '').trim();
  const list = S.activity.filter((a) => !q || a.userName.includes(q) || a.section.includes(q) || a.action.includes(q) || (a.details || '').includes(q)).slice().reverse();
  const { rows, pages } = paginate(list);
  root.innerHTML = '<div class="toolbar"><input id="flt-q" placeholder="بحث في السجل" value="' + esc(q) + '">' +
    '<button class="btn ghost" data-act="export-activity">⬇ تصدير CSV</button>' +
    '<span class="muted small">سجل النشاط لا يمكن مسحه من داخل النظام</span></div>' +
    (rows.length ? '<div class="card tblwrap"><table><thead><tr><th>وقت</th><th>مستخدم</th><th>قسم</th><th>إجراء</th><th>تفاصيل</th></tr></thead><tbody>' +
      rows.map((a) => '<tr><td>' + a.at.slice(0, 16).replace('T', ' ') + '</td><td>' + esc(a.userName) + '</td><td>' + esc(a.section) + '</td><td>' + esc(a.action) + '</td><td>' + esc(a.details) + '</td></tr>').join('') +
      '</tbody></table></div>' + pagerHTML(pages)
    : '<div class="card empty">لا نشاط مسجل</div>');
  $('#flt-q').oninput = (e) => { filters.q = e.target.value; page = 1; const v = e.target.value; render(); const i = $('#flt-q'); i.focus(); i.setSelectionRange(v.length, v.length); };
}

/* ---------- سلة المحذوفات ---------- */
function trashItems() {
  const out = [];
  const kinds = [['products','صنف'],['customers','عميل'],['suppliers','مورد'],['tickets','تذكرة صيانة'],['expenses','مصروف']];
  for (const [key, label] of kinds) {
    for (const r of S[key].filter((x) => x.deletedAt)) out.push({ key, label, record: r });
  }
  return out.sort((a, b) => a.record.deletedAt < b.record.deletedAt ? 1 : -1);
}
function viewTrash(root) {
  const items = trashItems();
  root.innerHTML = items.length
    ? '<div class="card tblwrap"><table><thead><tr><th>النوع</th><th>الاسم</th><th>حُذف في</th><th>إجراءات</th></tr></thead><tbody>' +
      items.map((it) => '<tr><td>' + it.label + '</td><td>' + esc(it.record.name || it.record.number || it.record.title || '') + '</td>' +
        '<td>' + it.record.deletedAt.slice(0, 16).replace('T', ' ') + '</td>' +
        '<td><div class="row"><button class="btn green small" data-act="restore-trash" data-kind="' + it.key + '" data-id="' + it.record.id + '">استعادة</button>' +
        (currentUser.role === 'manager' ? '<button class="btn danger small" data-act="purge-trash" data-kind="' + it.key + '" data-id="' + it.record.id + '">حذف نهائي</button>' : '') +
        '</div></td></tr>').join('') + '</tbody></table></div>'
    : '<div class="card empty"><div class="big">🗑</div>سلة المحذوفات فارغة</div>';
}

/* ---------- الإعدادات والنسخ والاستيراد ---------- */
function viewSettings(root) {
  const s = S.settings;
  root.innerHTML = '<div class="grid g2">' +
    '<div class="card"><h3>بيانات المحل</h3><form id="settings-form">' +
    field('اسم المحل', 'shopName', s.shopName) +
    '<div class="grid g2">' + field('الفرع', 'branch', s.branch) + field('الهاتف', 'phone', s.phone, 'tel') + '</div>' +
    field('العنوان', 'address', s.address) +
    '<div class="grid g3">' + field('العملة', 'currency', s.currency) +
    field('ضريبة %', 'taxPercent', s.taxPercent, 'number', 'min="0" step="0.1"') +
    selectField('حجم الطباعة', 'printSize', [['a4','A4'],['thermal','حراري 80مم']], s.printSize) + '</div>' +
    '<div class="field"><label>نص الضمان</label><textarea name="warrantyText" rows="2">' + esc(s.warrantyText) + '</textarea></div>' +
    field('سطر نهاية الفاتورة', 'invoiceFooter', s.invoiceFooter) +
    '<div class="grid g4">' +
    field('بادئة فاتورة', 'pf_invoice', s.prefixes.invoice) +
    field('بادئة أمر شراء', 'pf_purchaseOrder', s.prefixes.purchaseOrder) +
    field('بادئة أمر بيع', 'pf_salesOrder', s.prefixes.salesOrder) +
    field('بادئة تذكرة', 'pf_ticket', s.prefixes.ticket) + '</div>' +
    '<div class="grid g4">' +
    field('حد خصم المدير %', 'dl_manager', s.discountLimits.manager, 'number', 'min="0" max="100"') +
    field('حد خصم المحاسب %', 'dl_accountant', s.discountLimits.accountant, 'number', 'min="0" max="100"') +
    field('حد خصم البائع %', 'dl_seller', s.discountLimits.seller, 'number', 'min="0" max="100"') +
    field('حد خصم الفني %', 'dl_technician', s.discountLimits.technician, 'number', 'min="0" max="100"') + '</div>' +
    '<button class="btn">حفظ الإعدادات</button></form></div>' +
    '<div><div class="card"><h3>النسخ الاحتياطي</h3>' +
    '<p class="small muted">بياناتك محفوظة على هذا الجهاز/المتصفح. نزّل نسخة احتياطية بانتظام واحتفظ بها في مكان آمن.</p>' +
    '<div class="row"><button class="btn" data-act="backup-download">⬇ تنزيل نسخة احتياطية</button>' +
    '<label class="btn ghost" style="cursor:pointer">⬆ استعادة نسخة<input type="file" id="backup-file" accept=".json" class="hidden"></label></div></div>' +
    '<div class="card" style="margin-top:16px"><h3>المزامنة السحابية</h3>' +
    (cloudEnabled
      ? '<p class="small muted">الحالة: ' + SYNC_LABELS[syncStatus] + (cloudUser ? ' — الحساب: ' + esc(cloudUser.email || '') : '') +
        '<br>البيانات تُزامَن كاملة بين أجهزتك عبر مشروع Firebase الخاص بك، ولا يصل إليها إلا حسابك بقواعد الأمان. ' +
        'عند وصول تحديث أحدث من جهاز آخر تُحفظ نسخة احتياطية محلية تلقائية قبل الاستبدال. ' +
        'تنبيه: التحرير المتزامن من جهازين في نفس اللحظة قد يفقد تعديلًا — الأحدث يكسب.</p>' +
        (cloudUser ? '<button class="btn ghost small" id="cloud-logout-2">تسجيل الخروج السحابي</button>' : '')
      : '<p class="small muted">غير مفعّلة — النظام يعمل محليًا على هذا الجهاز فقط. للتفعيل املأ ملف cloud-config.js بقيم مشروع Firebase الخاص بك كما في README.</p>') +
    '</div>' +
    '<div class="card" style="margin-top:16px"><h3>استيراد بيانات النظام القديم (ترحيل)</h3>' +
    '<p class="small muted">ملف JSON فيه المنتجات والمخزون والعملاء والفواتير وتذاكر الصيانة والموردون وأسماء الموظفين (دون كلمات سر). ' +
    'سيعرض النظام معاينة ومطابقة للعدّادات والمجاميع قبل أي تنفيذ.</p>' +
    '<label class="btn amber" style="cursor:pointer">اختيار ملف الترحيل<input type="file" id="migration-file" accept=".json" class="hidden"></label>' +
    '<div id="migration-preview" style="margin-top:14px"></div></div>' +
    '<div class="card" style="margin-top:16px"><h3>تصدير CSV</h3><div class="row">' +
    '<button class="btn ghost small" data-act="csv-products">المنتجات</button>' +
    '<button class="btn ghost small" data-act="csv-invoices">الفواتير</button>' +
    '<button class="btn ghost small" data-act="csv-customers">العملاء</button>' +
    '<button class="btn ghost small" data-act="csv-suppliers">الموردون</button></div></div></div></div>';
  $('#settings-form').onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target); const d = {}; fd.forEach((v, k) => d[k] = v);
    Object.assign(S.settings, { shopName: d.shopName, branch: d.branch, phone: d.phone, address: d.address,
      currency: d.currency, taxPercent: Number(d.taxPercent), printSize: d.printSize,
      warrantyText: d.warrantyText, invoiceFooter: d.invoiceFooter });
    S.settings.prefixes = { invoice: d.pf_invoice, purchaseOrder: d.pf_purchaseOrder, salesOrder: d.pf_salesOrder, ticket: d.pf_ticket };
    S.settings.discountLimits = { manager: Number(d.dl_manager), accountant: Number(d.dl_accountant),
      seller: Number(d.dl_seller), technician: Number(d.dl_technician) };
    logActivity(S, currentUser, 'الإعدادات', 'تعديل إعدادات المحل', '');
    save(); render(); toast('تم حفظ الإعدادات');
  };
  const cl2 = $('#cloud-logout-2');
  if (cl2) cl2.onclick = () => confirmDialog('تسجيل الخروج السحابي', 'ستخرج من الحساب السحابي ومن النظام على هذا الجهاز، وتبقى البيانات المحلية كما هي. متأكد؟', cloudSignOut);
  $('#backup-file').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    confirmDialog('استعادة نسخة احتياطية', 'ستحل النسخة محل البيانات الحالية بالكامل. هل أنت متأكد؟', async () => {
      importBackup(S, currentUser, await file.text());
      toast('تمت استعادة النسخة الاحتياطية');
    }, true);
  };
  $('#migration-file').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    let data;
    try { data = JSON.parse(await file.text()); }
    catch (err) { toast('الملف ليس JSON صالحًا', true); return; }
    const v = validateMigration(data);
    const box = $('#migration-preview');
    box.innerHTML =
      '<div class="alert ' + (v.ok ? 'green' : 'red') + '">' +
      (v.ok ? '✓ الملف سليم والعدّادات والمجاميع متطابقة' : '✗ توجد مشاكل تمنع الاستيراد') + '</div>' +
      (v.errors.length ? '<div class="alert red">' + v.errors.map(esc).join('<br>') + '</div>' : '') +
      (v.warnings.length ? '<div class="alert amber">' + v.warnings.map(esc).join('<br>') + '</div>' : '') +
      '<div class="tblwrap"><table><thead><tr><th>القسم</th><th>العدد في الملف</th></tr></thead><tbody>' +
      [['المنتجات', v.counts.products], ['العملاء', v.counts.customers], ['الفواتير', v.counts.invoices],
       ['تذاكر الصيانة', v.counts.tickets], ['الموردون', v.counts.suppliers], ['الموظفون', v.counts.employees]]
        .map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('') +
      '<tr><td>مجموع الفواتير</td><td class="money">' + money(v.totals.invoicesTotal) + '</td></tr>' +
      '<tr><td>قيمة المخزون بالتكلفة</td><td class="money">' + money(v.totals.productsStockValue) + '</td></tr>' +
      '</tbody></table></div>' +
      (v.ok ? '<button class="btn green" id="migration-run" style="margin-top:12px">تنفيذ الاستيراد الآن</button>' : '');
    const runBtn = $('#migration-run');
    if (runBtn) runBtn.onclick = () => {
      try {
        const report = importMigration(S, currentUser, data);
        save();
        box.innerHTML = '<div class="alert green">✓ تم الاستيراد والمطابقة</div>' +
          '<div class="tblwrap"><table><tbody>' +
          '<tr><td>منتجات مستوردة</td><td>' + report.products + ' (تخطي مكرر: ' + report.productsSkipped + ')</td></tr>' +
          '<tr><td>وحدات مخزون</td><td>' + report.stockUnits + '</td></tr>' +
          '<tr><td>عملاء</td><td>' + report.customers + ' (تخطي مكرر: ' + report.customersSkipped + ')</td></tr>' +
          '<tr><td>فواتير</td><td>' + report.invoices + ' بمجموع ' + money(report.invoicesTotal) + '</td></tr>' +
          '<tr><td>تذاكر صيانة</td><td>' + report.tickets + '</td></tr>' +
          '<tr><td>موردون</td><td>' + report.suppliers + '</td></tr>' +
          '<tr><td>موظفون (بانتظار تعيين كلمة سر)</td><td>' + report.employees + '</td></tr>' +
          '<tr><td>مطابقة مجموع الفواتير</td><td>' + (report.matched ? '✓ متطابق' : '✗ غير متطابق') + '</td></tr>' +
          '</tbody></table></div>';
        toast('اكتمل استيراد بياناتك القديمة');
      } catch (err) { toast(err.message, true); }
    };
  };
}

const VIEWS = { dashboard: viewDashboard, pos: viewPOS, salesOrders: viewSalesOrders,
  purchaseOrders: viewPurchaseOrders, suppliers: viewSuppliers, maintenance: viewMaintenance,
  inventory: viewInventory, invoices: viewInvoices, customers: viewCustomers,
  expenses: viewExpenses, reports: viewReports, employees: viewEmployees,
  activity: viewActivity, trash: viewTrash, settings: viewSettings };

/* ---------- إجراءات عامة ---------- */
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn || !currentUser) return;
  const act = btn.dataset.act, id = btn.dataset.id;
  const softDelete = (kind, label) => {
    confirmDialog('حذف ' + label, 'سيُنقل إلى سلة المحذوفات ويمكن استعادته. متأكد؟', async () => {
      const rec = S[kind].find((x) => x.id === id);
      rec.deletedAt = nowISO();
      logActivity(S, currentUser, label, 'حذف إلى السلة', rec.name || rec.number || rec.title || '');
      toast('نُقل إلى سلة المحذوفات');
    }, true);
  };
  try {
    switch (act) {
      case 'logout': logActivity(S, currentUser, 'النظام', 'تسجيل خروج', ''); save();
        currentUser = null; localStorage.removeItem('fls-session'); render(); break;
      case 'goto': view = btn.dataset.v; page = 1; filters = {}; render(); break;
      case 'page-prev': page = Math.max(1, page - 1); render(); break;
      case 'page-next': page++; render(); break;
      case 'pos-save': savePOS(false); break;
      case 'pos-save-print': savePOS(true); break;
      case 'pos-clear': cart = []; render(); break;
      case 'pos-hold':
        if (!cart.length) { toast('السلة فارغة', true); break; }
        S.heldInvoices.push({ id: uid(), at: nowISO(), cart: JSON.parse(JSON.stringify(cart)), filters: { ...filters } });
        cart = []; filters = {}; save(); render(); toast('تم تعليق الفاتورة'); break;
      case 'pos-held': {
        const held = S.heldInvoices.pop();
        cart = held.cart; filters = held.filters || {}; save(); render(); toast('تمت استعادة الفاتورة المعلّقة'); break; }
      case 'new-po': newPurchaseOrder(); break;
      case 'receive-po': receivePO(id); break;
      case 'cancel-po': confirmDialog('إلغاء أمر شراء', 'لن يتغير المخزون. متأكد؟', async () => {
        cancelPurchaseOrder(S, currentUser, id); toast('تم إلغاء أمر الشراء'); }, true); break;
      case 'new-so': newSalesOrder(); break;
      case 'confirm-so': confirmSalesOrder(S, currentUser, id); save(); render(); toast('تم الحجز — قلّ المتاح دون خصم فعلي'); break;
      case 'deliver-so': deliverSO(id); break;
      case 'cancel-so': confirmDialog('إلغاء أمر بيع', 'سيُحرر الحجز ولن يتغير المخزون. متأكد؟', async () => {
        cancelSalesOrder(S, currentUser, id); toast('تم إلغاء أمر البيع'); }, true); break;
      case 'new-supplier': supplierForm(null); break;
      case 'edit-supplier': supplierForm(supplierById(S, id)); break;
      case 'del-supplier': softDelete('suppliers', 'مورد'); break;
      case 'supplier-stmt': supplierStatementModal(id); break;
      case 'supplier-pay': {
        const sup = supplierById(S, id);
        openModal('دفع للمورد: ' + sup.name,
          '<p>المستحق الحالي: <strong>' + money(supplierOwed(S, id)) + '</strong></p>' +
          field('المبلغ', 'amount', '', 'number', 'min="0" step="0.01" required') +
          selectField('طريقة الدفع', 'method', PAYMENT_METHODS.slice(0, 4)),
          async (d) => {
            const amt = Number(d.amount);
            if (!(amt > 0)) throw new Error('مبلغ غير صحيح');
            addSupplierLedger(S, id, 'payment', -amt, '', 'دفعة للمورد');
            addCashMove(S, currentUser, 'out', amt, 'دفعة مورد ' + sup.name, d.method);
            logActivity(S, currentUser, 'الموردون', 'دفع لمورد', sup.name + ' — ' + amt);
            toast('تم تسجيل الدفعة');
          }); break; }
      case 'new-ticket': ticketForm(null); break;
      case 'edit-ticket': ticketForm(S.tickets.find((t) => t.id === id)); break;
      case 'invoice-ticket': invoiceTicket(id); break;
      case 'print-ticket': {
        const t = S.tickets.find((x) => x.id === id);
        printHTML('إيصال', shopHeaderHTML() + '<h3>إيصال استلام صيانة ' + t.number + '</h3>' +
          '<p>العميل: ' + esc(t.customerName) + ' — ' + esc(t.customerPhone || '') + '<br>الجهاز: ' + esc(t.device) + ' ' + esc(t.model) +
          '<br>سيريال: ' + esc(t.serial || '—') + '<br>العطل: ' + esc(t.fault) +
          '<br>إكسسوارات مستلمة: ' + esc(t.accessories || 'لا شيء') +
          '<br>تكلفة تقديرية: ' + money(t.estimatedCost) + ' · عربون: ' + money(t.deposit) +
          '<br>تسليم متوقع: ' + esc(t.deliveryDate || '—') + '</p><p>' + esc(S.settings.warrantyText) + '</p>'); break; }
      case 'new-product': productForm(null); break;
      case 'edit-product': productForm(productById(S, id)); break;
      case 'del-product': softDelete('products', 'صنف'); break;
      case 'adjust-stock': adjustStock(id); break;
      case 'stock-count': stockCount(); break;
      case 'print-labels': {
        const labels = S.products.filter((p) => !p.deletedAt).map((p) =>
          '<div style="display:inline-block;border:1px solid #999;padding:10px;margin:5px;text-align:center;width:180px">' +
          '<strong>' + esc(p.name) + '</strong><br><span style="font-size:22px;letter-spacing:2px">||||| || ||||</span><br>' +
          esc(p.sku) + '<br>' + money(p.salePrice) + '</div>').join('');
        printHTML('ملصقات', '<h3>ملصقات الأصناف</h3>' + labels); break; }
      case 'invoice-detail': invoiceDetail(id); break;
      case 'print-invoice': printHTML('فاتورة', invoicePrintHTML(S.invoices.find((i) => i.id === id))); break;
      case 'return-invoice': returnInvoiceModal(id); break;
      case 'new-customer': customerForm(null); break;
      case 'edit-customer': customerForm(customerById(S, id)); break;
      case 'del-customer': softDelete('customers', 'عميل'); break;
      case 'customer-detail': customerDetail(id); break;
      case 'customer-pay': {
        const c = customerById(S, id);
        openModal('تسجيل دفعة من: ' + c.name,
          '<p>الرصيد المستحق: <strong>' + money(customerBalance(S, id)) + '</strong></p>' +
          field('المبلغ', 'amount', '', 'number', 'min="0" step="0.01" required') +
          selectField('طريقة الدفع', 'method', PAYMENT_METHODS.slice(0, 4)),
          async (d) => {
            const amt = Number(d.amount);
            if (!(amt > 0)) throw new Error('مبلغ غير صحيح');
            S.customerPayments.push({ id: uid(), at: nowISO(), customerId: id, amount: amt, method: d.method });
            addCashMove(S, currentUser, 'in', amt, 'دفعة عميل ' + c.name, d.method);
            logActivity(S, currentUser, 'العملاء', 'تسجيل دفعة', c.name + ' — ' + amt);
            toast('تم تسجيل الدفعة');
          }); break; }
      case 'new-expense':
        openModal('مصروف جديد',
          field('البيان', 'title', '', 'text', 'required') +
          '<div class="grid g2">' + field('التصنيف', 'category', '', 'text', 'placeholder="إيجار، كهرباء، نقل..."') +
          field('المبلغ', 'amount', '', 'number', 'min="0" step="0.01" required') +
          field('التاريخ', 'date', todayStr(), 'date') +
          selectField('طريقة الدفع', 'method', PAYMENT_METHODS.slice(0, 4)) + '</div>',
          async (d) => {
            S.expenses.push({ id: uid(), title: d.title, category: d.category || 'أخرى',
              amount: Number(d.amount), date: d.date, method: d.method, createdBy: currentUser.name });
            addCashMove(S, currentUser, 'out', Number(d.amount), 'مصروف: ' + d.title, d.method);
            logActivity(S, currentUser, 'المصروفات', 'إضافة مصروف', d.title + ' — ' + d.amount);
            toast('تم تسجيل المصروف');
          }); break;
      case 'del-expense': softDelete('expenses', 'مصروف'); break;
      case 'open-shift':
        openModal('فتح وردية', field('النقدية الافتتاحية في الخزنة', 'openingCash', cashBalance(S), 'number', 'step="0.01"'),
          async (d) => {
            S.shifts.push({ id: uid(), openedAt: nowISO(), openedBy: currentUser.name,
              openingCash: Number(d.openingCash), closedAt: null });
            logActivity(S, currentUser, 'الخزنة', 'فتح وردية', '');
            toast('تم فتح الوردية');
          }); break;
      case 'close-shift': {
        const shift = S.shifts.find((s) => !s.closedAt);
        const expected = cashBalance(S);
        openModal('إغلاق الوردية',
          '<p>النقدية المتوقعة في الخزنة: <strong>' + money(expected) + '</strong></p>' +
          field('النقدية الفعلية بعد العد', 'actualCash', expected, 'number', 'step="0.01"'),
          async (d) => {
            shift.closedAt = nowISO(); shift.closedBy = currentUser.name;
            shift.expectedCash = expected; shift.actualCash = Number(d.actualCash);
            shift.difference = r2(shift.actualCash - expected);
            logActivity(S, currentUser, 'الخزنة', 'إغلاق وردية', 'فرق ' + shift.difference);
            toast(shift.difference === 0 ? 'تم الإغلاق — الخزنة مطابقة' : 'تم الإغلاق — الفرق ' + money(shift.difference));
          }); break; }
      case 'export-report-csv': {
        const from = filters.from || todayStr().slice(0, 8) + '01';
        const to = filters.to || todayStr();
        const rep = salesReport(S, from, to);
        download('report-' + from + '-' + to + '.csv', toCSV([
          ['الفترة', from, to], ['المبيعات', rep.totalSales], ['التكلفة', rep.totalCost],
          ['الربح الإجمالي', rep.grossProfit], ['المصروفات', rep.expenses], ['صافي الربح', rep.netProfit],
          [], ['الصنف', 'كمية', 'إيراد', 'ربح'],
          ...Object.entries(rep.byProduct).map(([k, v]) => [k, v.qty, v.revenue, v.profit])
        ]), 'text/csv;charset=utf-8'); break; }
      case 'print-blank': {
        const rows = Array.from({ length: 14 }, (_, i) =>
          '<tr><td>' + (i + 1) + '</td><td style="height:26px"></td><td></td><td></td><td></td></tr>').join('');
        printHTML('كشف', shopHeaderHTML() + '<h3>كشف حساب / بيان</h3>' +
          '<p>العميل: ______________________ &nbsp; الجهاز: ______________________ &nbsp; التاريخ: ____________</p>' +
          '<table><thead><tr><th>#</th><th>البيان</th><th>كمية</th><th>سعر</th><th>إجمالي</th></tr></thead><tbody>' + rows + '</tbody></table>' +
          '<p style="text-align:left">الإجمالي: __________<br>العربون: __________<br>المتبقي: __________</p>' +
          '<p>' + esc(S.settings.warrantyText) + '</p><p>التوقيع: ________________ &nbsp;&nbsp; الختم:</p>'); break; }
      case 'new-employee': employeeForm(null); break;
      case 'edit-employee': employeeForm(S.users.find((u) => u.id === id)); break;
      case 'toggle-employee': {
        const u = S.users.find((x) => x.id === id);
        u.active = !u.active;
        logActivity(S, currentUser, 'الموظفون', u.active ? 'تفعيل موظف' : 'تعطيل موظف', u.name);
        save(); render(); break; }
      case 'export-activity':
        download('activity-log.csv', toCSV([['وقت','مستخدم','قسم','إجراء','تفاصيل'],
          ...S.activity.map((a) => [a.at, a.userName, a.section, a.action, a.details])]), 'text/csv;charset=utf-8'); break;
      case 'restore-trash': {
        const rec = S[btn.dataset.kind].find((x) => x.id === id);
        delete rec.deletedAt;
        logActivity(S, currentUser, 'سلة المحذوفات', 'استعادة', rec.name || rec.number || '');
        save(); render(); toast('تمت الاستعادة'); break; }
      case 'purge-trash':
        openModal('حذف نهائي', '<div class="alert red">هذا حذف نهائي لا يمكن التراجع عنه.</div>' +
          field('اكتب «حذف» للتأكيد', 'confirm', '', 'text', 'required'),
          async (d) => {
            if (d.confirm.trim() !== 'حذف') throw new Error('لم تكتب كلمة التأكيد صحيحة');
            const kind = btn.dataset.kind;
            const rec = S[kind].find((x) => x.id === id);
            S[kind] = S[kind].filter((x) => x.id !== id);
            logActivity(S, currentUser, 'سلة المحذوفات', 'حذف نهائي', rec.name || rec.number || '');
            toast('تم الحذف النهائي');
          }, { submitText: 'حذف نهائي' }); break;
      case 'backup-download':
        download('backup-' + todayStr() + '.json', exportBackup(S), 'application/json');
        logActivity(S, currentUser, 'النظام', 'تنزيل نسخة احتياطية', ''); save(); break;
      case 'csv-products':
        download('products.csv', toCSV([['SKU','الاسم','تصنيف','نوع','سعر بيع','تكلفة','متاح'],
          ...S.products.filter((p) => !p.deletedAt).map((p) => [p.sku, p.name, p.category, p.type, p.salePrice, p.costPrice, availableQty(S, p.id)])]), 'text/csv;charset=utf-8'); break;
      case 'csv-invoices':
        download('invoices.csv', toCSV([['رقم','تاريخ','عميل','إجمالي','مدفوع','متبقي','دفع','بائع','حالة'],
          ...S.invoices.map((i) => [i.number, i.date, i.customerName, i.total, i.paid, i.balance, payName(i.paymentMethod), i.sellerName, i.status])]), 'text/csv;charset=utf-8'); break;
      case 'csv-customers':
        download('customers.csv', toCSV([['الاسم','هاتف','عنوان','رصيد مستحق'],
          ...S.customers.filter((c) => !c.deletedAt).map((c) => [c.name, c.phone, c.address, customerBalance(S, c.id)])]), 'text/csv;charset=utf-8'); break;
      case 'csv-suppliers':
        download('suppliers.csv', toCSV([['المورد','هاتف','مستحق له'],
          ...S.suppliers.filter((s) => !s.deletedAt).map((s) => [s.name, s.phone, supplierOwed(S, s.id)])]), 'text/csv;charset=utf-8'); break;
    }
  } catch (err) { toast(err.message, true); }
});

/* اختصارات لوحة المفاتيح */
document.addEventListener('keydown', (e) => {
  if (!currentUser) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault(); const gs = $('#global-search'); if (gs) gs.focus();
  } else if (e.key === 'F2') { e.preventDefault(); view = 'pos'; filters = {}; render(); }
  else if (e.key === 'F3') { e.preventDefault(); view = 'purchaseOrders'; render(); newPurchaseOrder(); }
  else if (e.key === 'F4') { e.preventDefault(); view = 'salesOrders'; render(); newSalesOrder(); }
  else if (e.key === 'F6') { e.preventDefault(); ticketForm(null); }
  else if (e.key === 'Escape') { $('#modal-root').innerHTML = ''; }
});

/* إقلاع */
(async function boot() {
  await loadState();
  const sessionId = localStorage.getItem('fls-session');
  if (sessionId) {
    const user = S.users.find((u) => u.id === sessionId && u.active && !u.needsPassword);
    if (user) currentUser = user;
  }
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js?v=7').catch(() => {});
  }
  if (cloudEnabled) {
    $('#app').innerHTML = '<div class="authwrap"><div class="card authcard"><div class="logo">F</div>' +
      '<h1>جارٍ الاتصال بالمزامنة السحابية…</h1><p class="sub">لحظات ويظهر الدخول</p></div></div>';
    initCloud();
  } else {
    render();
  }
})();
}
