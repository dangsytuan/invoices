const { PrismaClient } = require('@prisma/client');
const TaxService = require('./src/services/TaxService');

const prisma = new PrismaClient();
const taxService = new TaxService();

// 6 trạng thái hóa đơn
const INVOICE_STATUS = {
  NEW: 1,           // 1 - Hoá đơn mới
  REPLACED_BY: 2,   // 2 - Hoá đơn thay thế
  ADJUSTED_BY: 3,   // 3 - Hoá đơn điều chỉnh
  BEEN_REPLACED: 4, // 4 - Hoá đơn đã bị thay thế
  BEEN_ADJUSTED: 5, // 5 - Hoá đơn đã bị điều chỉnh
  CANCELLED: 6,     // 6 - Hoá đơn đã bị huỷ
};

// Trạng thái có hiệu lực tính tồn kho: 1 (Mới), 2 (Thay thế), 3 (Điều chỉnh)
const ACTIVE_STOCK_TTHAI = [
  INVOICE_STATUS.NEW,
  INVOICE_STATUS.REPLACED_BY,
  INVOICE_STATUS.ADJUSTED_BY,
];

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toNumber(val, fallback = 0) {
  const num = Number(val);
  return Number.isNaN(num) ? fallback : num;
}

/**
 * Tìm hóa đơn trong DB theo bộ định danh
 */
async function findInvoiceByKey(keyObj, fallbackNbmst = '', tx = prisma) {
  const nbmst = normalizeText(keyObj?.nbmst || keyObj?.nbmsttc || fallbackNbmst);
  const khhdon = normalizeText(keyObj?.khhdon || keyObj?.khhdontc);
  const shdon = toNumber(keyObj?.shdon ?? keyObj?.shdontc, 0);
  const khmshdonRaw = keyObj?.khmshdon ?? keyObj?.khmshdontc;
  const khmshdon =
    khmshdonRaw !== undefined && khmshdonRaw !== null && khmshdonRaw !== ''
      ? toNumber(khmshdonRaw, 1)
      : null;

  if (!khhdon || !shdon) return null;

  return tx.invoice.findFirst({
    where: {
      ...(nbmst ? { nbmst } : {}),
      khhdon,
      shdon,
      ...(khmshdon !== null ? { khmshdon } : {}),
    },
    include: {
      stockTransactions: true,
    },
  });
}

/**
 * Dò productId theo tên chuẩn trong Product hoặc tên phụ trong ProductAlias
 */
async function resolveProductIdByName(rawName, tx = prisma) {
  const cleanName = normalizeText(rawName);
  if (!cleanName) return null;

  const product = await tx.product.findFirst({
    where: {
      name: {
        equals: cleanName,
        mode: 'insensitive',
      },
    },
    select: { id: true },
  });
  if (product) return product.id;

  const alias = await tx.productAlias.findFirst({
    where: {
      name: {
        equals: cleanName,
        mode: 'insensitive',
      },
    },
    select: { productId: true },
  });
  return alias ? alias.productId : null;
}

/**
 * Điều chỉnh tồn kho trực tiếp cho 1 sản phẩm theo delta nhập / xuất
 * sign = +1 (áp dụng giao dịch) hoặc -1 (hoàn tác giao dịch)
 */
async function applyStockDeltaForProduct(productId, txType, quantity, sign = 1, tx = prisma) {
  if (!productId) return;
  const qty = toNumber(quantity, 0);
  if (qty === 0) return;

  const product = await tx.product.findUnique({
    where: { id: productId },
    select: {
      id: true,
      isBundle: true,
      components: {
        select: {
          componentId: true,
          quantity: true,
        },
      },
    },
  });
  if (!product) return;

  if (txType === 'INBOUND') {
    const delta = sign * qty;
    await tx.product.update({
      where: { id: product.id },
      data: {
        totalImported: { increment: delta },
        stockBalance: { increment: delta },
      },
    });
  } else if (txType === 'OUTBOUND') {
    if (product.isBundle && Array.isArray(product.components) && product.components.length > 0) {
      for (const comp of product.components) {
        const compQty = qty * toNumber(comp.quantity, 1);
        const delta = sign * compQty;
        await tx.product.update({
          where: { id: comp.componentId },
          data: {
            totalExported: { increment: delta },
            stockBalance: { decrement: delta },
          },
        });
      }
    } else {
      const delta = sign * qty;
      await tx.product.update({
        where: { id: product.id },
        data: {
          totalExported: { increment: delta },
          stockBalance: { decrement: delta },
        },
      });
    }
  }
}

/**
 * Hoàn tác tồn kho của các StockTransaction hiện có thuộc 1 hóa đơn, rồi xóa chúng
 */
async function revertAndClearInvoiceStockTransactions(invoiceId, tx = prisma) {
  const existingTxList = await tx.stockTransaction.findMany({
    where: { invoiceId },
  });

  for (const sTx of existingTxList) {
    if (sTx.productId) {
      await applyStockDeltaForProduct(sTx.productId, sTx.type, sTx.quantity, -1, tx);
    }
  }

  await tx.stockTransaction.deleteMany({ where: { invoiceId } });
}

/**
 * Bước 1: Tạo hoặc cập nhật bản ghi Invoice & nối quan hệ hóa đơn liên quan
 */
async function upsertInvoiceRecord(rawInvoice, type, isSco = false, tx = prisma) {
  const invoiceType = type === 'sold' ? 'OUTBOUND' : 'INBOUND';
  const khmshdon = toNumber(rawInvoice.khmshdon, 1);
  const khhdon = normalizeText(rawInvoice.khhdon);
  const shdon = toNumber(rawInvoice.shdon, 0);
  const nbmst = normalizeText(rawInvoice.nbmst);
  const tthai = toNumber(rawInvoice.tthai, INVOICE_STATUS.NEW);

  let relatedInvoiceId = null;
  if (rawInvoice.relShdon && rawInvoice.relKhhdon) {
    const relTarget = await findInvoiceByKey(
      {
        nbmst: rawInvoice.relNbmst || nbmst,
        khhdon: rawInvoice.relKhhdon,
        shdon: rawInvoice.relShdon,
        khmshdon: rawInvoice.relKhmshdon,
      },
      nbmst,
      tx
    );
    if (relTarget) {
      relatedInvoiceId = relTarget.id;
    }
  }

  const payload = {
    type: invoiceType,
    isSco: Boolean(isSco),
    nbmst,
    nbten: normalizeText(rawInvoice.nbten),
    nbdchi: rawInvoice.nbdchi || null,
    nbstkhoan: rawInvoice.nbstkhoan || null,
    nbtnhang: rawInvoice.nbtnhang || null,
    nbsdthoai: rawInvoice.nbsdthoai || null,
    nbdctdtu: rawInvoice.nbdctdtu || null,
    nmmst: normalizeText(rawInvoice.nmmst),
    nmten: normalizeText(rawInvoice.nmten),
    nmdchi: rawInvoice.nmdchi || null,
    nmsdthoai: rawInvoice.nmsdthoai || null,
    nmdctdtu: rawInvoice.nmdctdtu || null,
    khmshdon,
    khhdon,
    shdon,
    hdon: rawInvoice.hdon || '01',
    thdon: rawInvoice.thdon || 'Hóa đơn giá trị gia tăng',
    tthai,
    relNbmst: rawInvoice.relNbmst || null,
    relKhmshdon: rawInvoice.relKhmshdon != null ? toNumber(rawInvoice.relKhmshdon, null) : null,
    relKhhdon: rawInvoice.relKhhdon || null,
    relShdon: rawInvoice.relShdon != null ? toNumber(rawInvoice.relShdon, null) : null,
    cqt: rawInvoice.cqt || null,
    hsgoc: rawInvoice.hsgoc || null,
    hsgcma: rawInvoice.hsgcma || null,
    mhdon: rawInvoice.mhdon || null,
    ncma: rawInvoice.ncma ? new Date(rawInvoice.ncma) : null,
    nky: rawInvoice.nky ? new Date(rawInvoice.nky) : null,
    tdlap: rawInvoice.tdlap ? new Date(rawInvoice.tdlap) : new Date(),
    dvtte: rawInvoice.dvtte || 'VND',
    tgtcthue: toNumber(rawInvoice.tgtcthue, 0),
    tgtthue: toNumber(rawInvoice.tgtthue, 0),
    tgtttbso: toNumber(rawInvoice.tgtttbso, 0),
    tgtttbchu: rawInvoice.tgtttbchu || null,
    thtttoan: rawInvoice.thtttoan || null,
    ...(relatedInvoiceId ? { relatedInvoiceId } : {}),
  };

  const existing = await tx.invoice.findFirst({
    where: { nbmst, khhdon, shdon, khmshdon },
  });

  let savedInvoice;
  if (existing) {
    savedInvoice = await tx.invoice.update({
      where: { id: existing.id },
      data: {
        ...payload,
        relatedInvoiceId: relatedInvoiceId || existing.relatedInvoiceId,
      },
    });
  } else {
    savedInvoice = await tx.invoice.create({
      data: payload,
    });
  }

  // Nối ngược nếu có hóa đơn khác đã lưu trước đó mà trỏ rel* tới hóa đơn này
  await tx.invoice.updateMany({
    where: {
      relatedInvoiceId: null,
      relKhhdon: khhdon,
      relShdon: shdon,
      relKhmshdon: khmshdon,
    },
    data: {
      relatedInvoiceId: savedInvoice.id,
    },
  });

  return savedInvoice;
}

/**
 * Bước 2: Đồng bộ InvoiceDetail, tự tạo Product mới khi INBOUND,
 * hoàn tác tồn kho cũ rồi điều chỉnh tăng/giảm trực tiếp theo trạng thái [1, 2, 3]
 */
async function syncInvoiceDetailsAndAdjustStock(invoice, detailItems, tx = prisma) {
  await revertAndClearInvoiceStockTransactions(invoice.id, tx);
  await tx.invoiceDetail.deleteMany({ where: { invoiceId: invoice.id } });

  const items = Array.isArray(detailItems) ? detailItems : [];
  const isActiveForStock = ACTIVE_STOCK_TTHAI.includes(toNumber(invoice.tthai, 0));

  for (const item of items) {
    const productName = normalizeText(item.ten) || 'Hàng hóa không tên';
    const unitVal = normalizeText(item.dvtinh) || null;
    const quantity = toNumber(item.sluong, 0);
    const unitPrice = toNumber(item.dgia, 0);
    const totalAmount = toNumber(item.thtien, 0);

    let matchedProductId = await resolveProductIdByName(productName, tx);
    if (!matchedProductId && invoice.type === 'INBOUND') {
      const createdProduct = await tx.product.create({
        data: {
          name: productName,
          unit: unitVal,
          totalImported: 0,
          totalExported: 0,
          stockBalance: 0,
        },
      });
      matchedProductId = createdProduct.id;
    }

    await tx.invoiceDetail.create({
      data: {
        invoiceId: invoice.id,
        stt: toNumber(item.stt, 1),
        ten: productName,
        dvtinh: unitVal,
        sluong: quantity,
        dgia: unitPrice,
        thtien: totalAmount,
        tsuat: toNumber(item.tsuat, 0),
        ltsuat: item.ltsuat || String(item.tsuat ?? 0),
        stckhau: toNumber(item.stckhau, 0),
      },
    });

    if (isActiveForStock) {
      await tx.stockTransaction.create({
        data: {
          invoiceId: invoice.id,
          productId: matchedProductId,
          type: invoice.type,
          productName,
          unit: unitVal,
          quantity,
          unitPrice,
          totalAmount,
          transactionDate: invoice.tdlap,
        },
      });

      if (matchedProductId) {
        await applyStockDeltaForProduct(matchedProductId, invoice.type, quantity, +1, tx);
      }
    }
  }
}

/**
 * Bước 3: Xử lý khi có hóa đơn thay thế (tthai = 2) & đồng bộ trạng thái/liên kết hai chiều
 */
async function handleReplacementAndRelations(invoice, rawInvoice, relList, tx = prisma) {
  if (
    toNumber(invoice.tthai, 0) === INVOICE_STATUS.REPLACED_BY &&
    rawInvoice.relShdon &&
    rawInvoice.relKhhdon
  ) {
    const targetInvoice = await findInvoiceByKey(
      {
        nbmst: rawInvoice.relNbmst || invoice.nbmst,
        khhdon: rawInvoice.relKhhdon,
        shdon: rawInvoice.relShdon,
        khmshdon: rawInvoice.relKhmshdon,
      },
      invoice.nbmst,
      tx
    );

    if (targetInvoice) {
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { relatedInvoiceId: targetInvoice.id },
      });

      if (
        ![INVOICE_STATUS.BEEN_REPLACED, INVOICE_STATUS.CANCELLED].includes(
          toNumber(targetInvoice.tthai, 0)
        )
      ) {
        await tx.invoice.update({
          where: { id: targetInvoice.id },
          data: { tthai: INVOICE_STATUS.BEEN_REPLACED },
        });
      }

      await revertAndClearInvoiceStockTransactions(targetInvoice.id, tx);
    }
  }

  if (Array.isArray(relList) && relList.length > 0) {
    for (const relItem of relList) {
      const foundRel = await findInvoiceByKey(relItem, invoice.nbmst, tx);
      if (!foundRel) continue;

      const relTthai = toNumber(relItem.tthai, NaN);
      if (!Number.isNaN(relTthai) && relTthai !== toNumber(foundRel.tthai, -1)) {
        await tx.invoice.update({
          where: { id: foundRel.id },
          data: {
            tthai: relTthai,
            relatedInvoiceId: foundRel.relatedInvoiceId || invoice.id,
          },
        });

        if (!ACTIVE_STOCK_TTHAI.includes(relTthai)) {
          await revertAndClearInvoiceStockTransactions(foundRel.id, tx);
        }
      } else if (!foundRel.relatedInvoiceId && foundRel.id !== invoice.id) {
        await tx.invoice.update({
          where: { id: foundRel.id },
          data: { relatedInvoiceId: invoice.id },
        });
      }
    }
  }
}

/**
 * Bước 4: Tự động liên kết lại các StockTransaction đang có productId = null
 * (ví dụ trường hợp hóa đơn xuất được xử lý trước hóa đơn nhập)
 */
async function relinkUnmatchedStockTransactions(tx = prisma) {
  const unmatchedList = await tx.stockTransaction.findMany({
    where: {
      productId: null,
      invoice: {
        tthai: { in: ACTIVE_STOCK_TTHAI },
      },
    },
  });

  let relinkedCount = 0;

  for (const sTx of unmatchedList) {
    const matchedProductId = await resolveProductIdByName(sTx.productName, tx);
    if (!matchedProductId) continue;

    await tx.stockTransaction.update({
      where: { id: sTx.id },
      data: { productId: matchedProductId },
    });

    await applyStockDeltaForProduct(matchedProductId, sTx.type, sTx.quantity, +1, tx);
    relinkedCount++;
  }

  return relinkedCount;
}

/**
 * Xử lý 1 lô hóa đơn từ TaxService và điều chỉnh tồn kho trực tiếp theo từng hóa đơn
 */
async function processInvoiceBatch(invoices, type, isSco = false) {
  if (!Array.isArray(invoices) || invoices.length === 0) return;

  for (const rawInvoice of invoices) {
    const incomingTthai = toNumber(rawInvoice.tthai, INVOICE_STATUS.NEW);
    const existing = await prisma.invoice.findFirst({
      where: {
        nbmst: normalizeText(rawInvoice.nbmst),
        khhdon: normalizeText(rawInvoice.khhdon),
        shdon: toNumber(rawInvoice.shdon, 0),
        khmshdon: toNumber(rawInvoice.khmshdon, 1),
      },
      select: { id: true, tthai: true },
    });

    const isReplacement = incomingTthai === INVOICE_STATUS.REPLACED_BY;
    if (existing && toNumber(existing.tthai, -1) === incomingTthai && !isReplacement && !rawInvoice.relShdon) {
      console.log(`- Bỏ qua hóa đơn không đổi trạng thái: ${rawInvoice.shdon}`);
      continue;
    }

    await taxService.sleep(1500);

    const detailType = isSco ? 'sco' : type === 'sold' ? 'sold' : 'purchase';
    const detailData = await taxService.getInvoiceDetail(
      rawInvoice.nbmst,
      rawInvoice.khhdon,
      rawInvoice.shdon,
      rawInvoice.khmshdon,
      detailType
    );

    const relList = isSco
      ? await taxService.getScoRelativeInvoices(
          rawInvoice.nbmst,
          rawInvoice.khmshdon,
          rawInvoice.khhdon,
          rawInvoice.shdon
        )
      : await taxService.getRelativeInvoices(
          rawInvoice.nbmst,
          rawInvoice.khmshdon,
          rawInvoice.khhdon,
          rawInvoice.shdon,
          detailType
        );

    await prisma.$transaction(async (tx) => {
      const invoice = await upsertInvoiceRecord(rawInvoice, type, isSco, tx);
      await syncInvoiceDetailsAndAdjustStock(invoice, detailData?.hdhhdvu, tx);
      await handleReplacementAndRelations(invoice, rawInvoice, relList, tx);
    });

    console.log(`+ Đã đồng bộ & điều chỉnh tồn kho cho hóa đơn ${rawInvoice.shdon} (tthai=${incomingTthai}, type=${type}, isSco=${isSco})`);
  }
}

async function syncAllInvoices() {
  const now = new Date();
  const fromDay = new Date();
  fromDay.setDate(now.getDate() - 2);

  // 1. Đồng bộ hóa đơn mua vào trước để tạo / chuẩn hóa Product
  const purchaseRes = await taxService.getPurchaseInvoices(fromDay, now);
  if (purchaseRes.success) {
    await processInvoiceBatch(purchaseRes.data, 'purchase', false);
  }

  await taxService.sleep(5000);

  // 2. Đồng bộ hóa đơn máy tính tiền mua vào
  const scoRes = await taxService.getPurchaseFromCashRegister(fromDay, now);
  if (scoRes.success) {
    await processInvoiceBatch(scoRes.data, 'purchase', true);
  }

  await taxService.sleep(5000);

  // 3. Đồng bộ hóa đơn bán ra sau cùng
  const soldRes = await taxService.getSoldInvoices(fromDay, now);
  if (soldRes.success) {
    await processInvoiceBatch(soldRes.data, 'sold', false);
  }

  // 4. Nối lại các giao dịch từng bị productId = null nếu nay đã có Product / ProductAlias
  const relinked = await prisma.$transaction(async (tx) => {
    return relinkUnmatchedStockTransactions(tx);
  });
  if (relinked > 0) {
    console.log(`🔗 Đã tự động liên kết và cập nhật tồn kho cho ${relinked} giao dịch chưa có mã hàng.`);
  }
}

(async () => {
  try {
    await syncAllInvoices();
  } catch (error) {
    console.error('Lỗi khi đồng bộ hóa đơn và điều chỉnh tồn kho:', error);
  } finally {
    await prisma.$disconnect();
  }
})();