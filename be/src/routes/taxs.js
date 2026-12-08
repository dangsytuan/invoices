const express = require('express');
const router = express.Router();
const { PrismaClient } = require('@prisma/client');
const TaxService = require('../services/TaxService');

const prisma = new PrismaClient();
const taxService = new TaxService();

taxService.loadSavedToken();

// 6 trạng thái hóa đơn
const INVOICE_STATUS = {
  NEW: 1,           // 1 - Hoá đơn mới
  REPLACED_BY: 2,   // 2 - Hoá đơn thay thế
  ADJUSTED_BY: 3,   // 3 - Hoá đơn điều chỉnh
  BEEN_REPLACED: 4, // 4 - Hoá đơn đã bị thay thế
  BEEN_ADJUSTED: 5, // 5 - Hoá đơn đã bị điều chỉnh
  CANCELLED: 6,     // 6 - Hoá đơn đã bị huỷ
};

const STATUS_LABELS = {
  1: '1 - Hoá đơn mới',
  2: '2 - Hoá đơn thay thế',
  3: '3 - Hoá đơn điều chỉnh',
  4: '4 - Hoá đơn đã bị thay thế',
  5: '5 - Hoá đơn đã bị điều chỉnh',
  6: '6 - Hoá đơn đã bị huỷ',
};

// Trạng thái có hiệu lực tính tồn kho: 1 (Mới), 2 (Thay thế), 3 (Điều chỉnh)
const ACTIVE_STOCK_TTHAI = [
  INVOICE_STATUS.NEW,
  INVOICE_STATUS.REPLACED_BY,
  INVOICE_STATUS.ADJUSTED_BY,
];

const TIMEZONE = 'Asia/Ho_Chi_Minh';
let isSyncingInvoices = false;

function formatVnTime(date = new Date()) {
  return date.toLocaleString('vi-VN', {
    timeZone: TIMEZONE,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function statusLabel(code) {
  return STATUS_LABELS[code] || `Trạng thái ${code}`;
}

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
    select: { id: true, name: true },
  });
  if (product) return { id: product.id, name: product.name, matchedBy: 'Product' };

  const alias = await tx.productAlias.findFirst({
    where: {
      name: {
        equals: cleanName,
        mode: 'insensitive',
      },
    },
    select: {
      productId: true,
      product: { select: { name: true } },
    },
  });
  if (alias) {
    return {
      id: alias.productId,
      name: alias.product?.name || cleanName,
      matchedBy: 'ProductAlias',
    };
  }

  return null;
}

/**
 * Điều chỉnh tồn kho trực tiếp cho 1 sản phẩm theo delta nhập / xuất
 * sign = +1 (áp dụng giao dịch) hoặc -1 (hoàn tác giao dịch)
 */
async function applyStockDeltaForProduct(productId, txType, quantity, sign = 1, logs = [], tx = prisma) {
  if (!productId) return;
  const qty = toNumber(quantity, 0);
  if (qty === 0) return;

  const product = await tx.product.findUnique({
    where: { id: productId },
    select: {
      id: true,
      name: true,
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

  const actionText = sign > 0 ? 'Áp dụng' : 'Hoàn tác';

  if (txType === 'INBOUND') {
    const delta = sign * qty;
    const updated = await tx.product.update({
      where: { id: product.id },
      data: {
        totalImported: { increment: delta },
        stockBalance: { increment: delta },
      },
      select: { name: true, totalImported: true, stockBalance: true },
    });
    logs.push(
      `   ↳ [${actionText} NHẬP] "${updated.name}": import ${delta >= 0 ? `+${delta}` : delta}, tồn kho ${delta >= 0 ? `+${delta}` : delta} (import=${updated.totalImported}, tồn=${updated.stockBalance})`
    );
  } else if (txType === 'OUTBOUND') {
    if (product.isBundle && Array.isArray(product.components) && product.components.length > 0) {
      logs.push(`   ↳ [${actionText} XUẤT COMBO] "${product.name}" x${qty} (bung linh kiện):`);
      for (const comp of product.components) {
        const compQty = qty * toNumber(comp.quantity, 1);
        const delta = sign * compQty;
        const updatedComp = await tx.product.update({
          where: { id: comp.componentId },
          data: {
            totalExported: { increment: delta },
            stockBalance: { decrement: delta },
          },
          select: { name: true, totalExported: true, stockBalance: true },
        });
        logs.push(
          `      • Linh kiện "${updatedComp.name}" (x${toNumber(comp.quantity, 1)}/bộ): export ${delta >= 0 ? `+${delta}` : delta}, tồn kho ${-delta >= 0 ? `+${-delta}` : -delta} (export=${updatedComp.totalExported}, tồn=${updatedComp.stockBalance})`
        );
      }
    } else {
      const delta = sign * qty;
      const updated = await tx.product.update({
        where: { id: product.id },
        data: {
          totalExported: { increment: delta },
          stockBalance: { decrement: delta },
        },
        select: { name: true, totalExported: true, stockBalance: true },
      });
      logs.push(
        `   ↳ [${actionText} XUẤT] "${updated.name}": export ${delta >= 0 ? `+${delta}` : delta}, tồn kho ${-delta >= 0 ? `+${-delta}` : -delta} (export=${updated.totalExported}, tồn=${updated.stockBalance})`
      );
    }
  }
}

/**
 * Hoàn tác tồn kho của các StockTransaction hiện có thuộc 1 hóa đơn, rồi xóa chúng
 */
async function revertAndClearInvoiceStockTransactions(invoiceId, logs = [], tx = prisma) {
  const existingTxList = await tx.stockTransaction.findMany({
    where: { invoiceId },
  });

  if (existingTxList.length === 0) return;

  for (const sTx of existingTxList) {
    if (sTx.productId) {
      await applyStockDeltaForProduct(sTx.productId, sTx.type, sTx.quantity, -1, logs, tx);
    }
  }

  const deleted = await tx.stockTransaction.deleteMany({ where: { invoiceId } });
  if (deleted.count > 0) {
    logs.push(`   ↳ Đã xóa ${deleted.count} StockTransaction cũ của hóa đơn.`);
  }
}

/**
 * Bước 1: Tạo hoặc cập nhật bản ghi Invoice & nối quan hệ hóa đơn liên quan
 */
async function upsertInvoiceRecord(rawInvoice, type, isSco = false, logs = [], tx = prisma) {
  const invoiceType = type === 'sold' ? 'OUTBOUND' : 'INBOUND';
  const khmshdon = toNumber(rawInvoice.khmshdon, 1);
  const khhdon = normalizeText(rawInvoice.khhdon);
  const shdon = toNumber(rawInvoice.shdon, 0);
  const nbmst = normalizeText(rawInvoice.nbmst);
  const tthai = toNumber(rawInvoice.tthai, INVOICE_STATUS.NEW);

  let relatedInvoiceId = null;
  let relTargetInfo = null;
  if (rawInvoice.relShdon && rawInvoice.relKhhdon) {
    relTargetInfo = await findInvoiceByKey(
      {
        nbmst: rawInvoice.relNbmst || nbmst,
        khhdon: rawInvoice.relKhhdon,
        shdon: rawInvoice.relShdon,
        khmshdon: rawInvoice.relKhmshdon,
      },
      nbmst,
      tx
    );
    if (relTargetInfo) {
      relatedInvoiceId = relTargetInfo.id;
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
    const oldTthai = toNumber(existing.tthai, -1);
    savedInvoice = await tx.invoice.update({
      where: { id: existing.id },
      data: {
        ...payload,
        relatedInvoiceId: relatedInvoiceId || existing.relatedInvoiceId,
      },
    });
    if (oldTthai !== tthai) {
      logs.push(
        `   ↳ Cập nhật HĐ #${shdon} (${khhdon}): ${statusLabel(oldTthai)} -> ${statusLabel(tthai)}`
      );
    } else {
      logs.push(`   ↳ Cập nhật HĐ #${shdon} (${khhdon}) [${statusLabel(tthai)}]`);
    }
  } else {
    savedInvoice = await tx.invoice.create({
      data: payload,
    });
    logs.push(
      `   ↳ Tạo mới HĐ #${shdon} (${khhdon}) | ${invoiceType}${isSco ? '/SCO' : ''} | ${statusLabel(tthai)}`
    );
  }

  if (relTargetInfo) {
    logs.push(
      `   ↳ Nối liên kết HĐ #${shdon} (${khhdon}) -> HĐ #${relTargetInfo.shdon} (${relTargetInfo.khhdon})`
    );
  }

  const backLinked = await tx.invoice.updateMany({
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
  if (backLinked.count > 0) {
    logs.push(
      `   ↳ Nối ngược ${backLinked.count} hóa đơn đã lưu trước đó trỏ tới HĐ #${shdon} (${khhdon})`
    );
  }

  return savedInvoice;
}

/**
 * Bước 2: Đồng bộ InvoiceDetail, tự tạo Product mới khi INBOUND,
 * hoàn tác tồn kho cũ rồi điều chỉnh tăng/giảm trực tiếp theo trạng thái [1, 2, 3]
 */
async function syncInvoiceDetailsAndAdjustStock(invoice, detailItems, logs = [], tx = prisma) {
  await revertAndClearInvoiceStockTransactions(invoice.id, logs, tx);
  await tx.invoiceDetail.deleteMany({ where: { invoiceId: invoice.id } });

  const items = Array.isArray(detailItems) ? detailItems : [];
  const isActiveForStock = ACTIVE_STOCK_TTHAI.includes(toNumber(invoice.tthai, 0));

  if (!isActiveForStock) {
    logs.push(
      `   ↳ HĐ #${invoice.shdon} (${statusLabel(invoice.tthai)}) không thuộc [1, 2, 3] -> bỏ qua tính tồn kho.`
    );
  }

  for (const item of items) {
    const productName = normalizeText(item.ten) || 'Hàng hóa không tên';
    const unitVal = normalizeText(item.dvtinh) || null;
    const quantity = toNumber(item.sluong, 0);
    const unitPrice = toNumber(item.dgia, 0);
    const totalAmount = toNumber(item.thtien, 0);

    let matched = await resolveProductIdByName(productName, tx);
    let matchedProductId = matched ? matched.id : null;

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
      matched = { id: createdProduct.id, name: createdProduct.name, matchedBy: 'Tạo mới INBOUND' };
      logs.push(`   ↳ [Tạo Product mới] "${productName}" (ĐVT: ${unitVal || 'không có'})`);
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
        logs.push(
          `   ↳ Tạo StockTransaction [${invoice.type}] "${productName}" SL=${quantity} (khớp qua ${matched.matchedBy}: "${matched.name}")`
        );
        await applyStockDeltaForProduct(matchedProductId, invoice.type, quantity, +1, logs, tx);
      } else {
        logs.push(
          `   ↳ Tạo StockTransaction [${invoice.type}] "${productName}" SL=${quantity} -> productId = null (chờ liên kết)`
        );
      }
    }
  }
}

/**
 * Bước 3: Xử lý khi có hóa đơn thay thế (tthai = 2) & đồng bộ trạng thái/liên kết hai chiều
 */
async function handleReplacementAndRelations(invoice, rawInvoice, relList, logs = [], tx = prisma) {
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

      const oldTargetTthai = toNumber(targetInvoice.tthai, 0);
      if (
        ![INVOICE_STATUS.BEEN_REPLACED, INVOICE_STATUS.CANCELLED].includes(oldTargetTthai)
      ) {
        await tx.invoice.update({
          where: { id: targetInvoice.id },
          data: { tthai: INVOICE_STATUS.BEEN_REPLACED },
        });
        logs.push(
          `   ↳ HĐ bị thay thế #${targetInvoice.shdon} (${targetInvoice.khhdon}): ${statusLabel(oldTargetTthai)} -> ${statusLabel(INVOICE_STATUS.BEEN_REPLACED)}`
        );
      }

      await revertAndClearInvoiceStockTransactions(targetInvoice.id, logs, tx);
    }
  }

  if (Array.isArray(relList) && relList.length > 0) {
    for (const relItem of relList) {
      const foundRel = await findInvoiceByKey(relItem, invoice.nbmst, tx);
      if (!foundRel) continue;

      const relTthai = toNumber(relItem.tthai, NaN);
      const oldRelTthai = toNumber(foundRel.tthai, -1);

      if (!Number.isNaN(relTthai) && relTthai !== oldRelTthai) {
        await tx.invoice.update({
          where: { id: foundRel.id },
          data: {
            tthai: relTthai,
            relatedInvoiceId: foundRel.relatedInvoiceId || invoice.id,
          },
        });
        logs.push(
          `   ↳ [Liên quan 2 chiều] HĐ #${foundRel.shdon} (${foundRel.khhdon}): ${statusLabel(oldRelTthai)} -> ${statusLabel(relTthai)}`
        );

        if (!ACTIVE_STOCK_TTHAI.includes(relTthai)) {
          await revertAndClearInvoiceStockTransactions(foundRel.id, logs, tx);
        }
      } else if (!foundRel.relatedInvoiceId && foundRel.id !== invoice.id) {
        await tx.invoice.update({
          where: { id: foundRel.id },
          data: { relatedInvoiceId: invoice.id },
        });
        logs.push(
          `   ↳ [Liên quan 2 chiều] Đã nối liên kết HĐ #${invoice.shdon} <-> HĐ #${foundRel.shdon} (${foundRel.khhdon})`
        );
      }
    }
  }
}

/**
 * Bước 4: Tự động liên kết lại các StockTransaction đang có productId = null
 */
async function relinkUnmatchedStockTransactions(tx = prisma) {
  const unmatchedList = await tx.stockTransaction.findMany({
    where: {
      productId: null,
      invoice: {
        tthai: { in: ACTIVE_STOCK_TTHAI },
      },
    },
    include: {
      invoice: { select: { shdon: true, khhdon: true } },
    },
  });

  const relinkLogs = [];

  for (const sTx of unmatchedList) {
    const matched = await resolveProductIdByName(sTx.productName, tx);
    if (!matched) continue;

    await tx.stockTransaction.update({
      where: { id: sTx.id },
      data: { productId: matched.id },
    });

    relinkLogs.push(
      `🔗 [Relink] HĐ #${sTx.invoice?.shdon || ''} (${sTx.invoice?.khhdon || ''}) | "${sTx.productName}" [${sTx.type}] SL=${sTx.quantity} -> "${matched.name}" (${matched.matchedBy})`
    );
    await applyStockDeltaForProduct(matched.id, sTx.type, sTx.quantity, +1, relinkLogs, tx);
  }

  return relinkLogs;
}

/**
 * Xử lý 1 lô hóa đơn từ TaxService và điều chỉnh tồn kho trực tiếp theo từng hóa đơn
 */
async function processInvoiceBatch(invoices, type, isSco = false, summary = null) {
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

    const invoiceLogs = [];
    await prisma.$transaction(async (tx) => {
      const invoice = await upsertInvoiceRecord(rawInvoice, type, isSco, invoiceLogs, tx);
      await syncInvoiceDetailsAndAdjustStock(invoice, detailData?.hdhhdvu, invoiceLogs, tx);
      await handleReplacementAndRelations(invoice, rawInvoice, relList, invoiceLogs, tx);
    });

    if (summary) {
      summary.processedInvoices += 1;
      if (!existing) summary.createdInvoices += 1;
      else summary.updatedInvoices += 1;
      summary.allChanges.push(...invoiceLogs);
    }

    console.log(
      `\n+ Đã đồng bộ & điều chỉnh tồn kho cho hóa đơn ${rawInvoice.shdon} (tthai=${incomingTthai}, type=${type}, isSco=${isSco})`
    );
    for (const line of invoiceLogs) {
      console.log(line);
    }
  }
}

async function syncAllInvoices(days = 2) {
  const safeDays = Math.max(1, Math.min(toNumber(days, 2), 90));
  const startTime = new Date();
  console.log(`\n============================================================`);
  console.log(`🚀 BẮT ĐẦU ĐỒNG BỘ HÓA ĐƠN (${safeDays} ngày) LÚC [${formatVnTime(startTime)}]`);
  console.log(`============================================================`);

  const summary = {
    days: safeDays,
    processedInvoices: 0,
    createdInvoices: 0,
    updatedInvoices: 0,
    relinkedCount: 0,
    allChanges: [],
  };

  const now = new Date();
  const fromDay = new Date();
  fromDay.setDate(now.getDate() - safeDays);

  // 1. Đồng bộ hóa đơn mua vào trước để tạo / chuẩn hóa Product
  const purchaseRes = await taxService.getPurchaseInvoices(fromDay, now);
  if (purchaseRes.success) {
    await processInvoiceBatch(purchaseRes.data, 'purchase', false, summary);
  }

  await taxService.sleep(5000);

  // 2. Đồng bộ hóa đơn máy tính tiền mua vào
  const scoRes = await taxService.getPurchaseFromCashRegister(fromDay, now);
  if (scoRes.success) {
    await processInvoiceBatch(scoRes.data, 'purchase', true, summary);
  }

  await taxService.sleep(5000);

  // 3. Đồng bộ hóa đơn bán ra sau cùng
  const soldRes = await taxService.getSoldInvoices(fromDay, now);
  if (soldRes.success) {
    await processInvoiceBatch(soldRes.data, 'sold', false, summary);
  }

  // 4. Nối lại các giao dịch từng bị productId = null nếu nay đã có Product / ProductAlias
  const relinkLogs = await prisma.$transaction(async (tx) => {
    return relinkUnmatchedStockTransactions(tx);
  });

  if (relinkLogs.length > 0) {
    summary.relinkedCount = relinkLogs.length;
    summary.allChanges.push(...relinkLogs);
    console.log(`\n🔗 Đã tự động liên kết và cập nhật tồn kho cho ${relinkLogs.length} giao dịch chưa có mã hàng:`);
    for (const rLine of relinkLogs) {
      console.log(rLine);
    }
  }

  console.log(`\n------------------------------------------------------------`);
  console.log(`📋 TỔNG KẾT ĐỒNG BỘ [${formatVnTime(new Date())}]:`);
  console.log(
    `   - HĐ có thay đổi: ${summary.processedInvoices} (Tạo mới: ${summary.createdInvoices}, Cập nhật: ${summary.updatedInvoices})`
  );
  console.log(`   - Giao dịch relink: ${summary.relinkedCount}`);
  console.log(`   - Dòng biến động chi tiết: ${summary.allChanges.length}`);
  if (summary.allChanges.length === 0) {
    console.log(`   - Không có thay đổi hóa đơn hoặc tồn kho nào.`);
  }
  console.log(`------------------------------------------------------------\n`);

  return summary;
}

/**
 * @route   POST /api/tax/login
 * @desc    Đăng nhập vào hệ thống Tổng cục Thuế (Tự động giải Captcha)
 * @access  Public
 */
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Vui lòng cung cấp username và password!' });
    }

    const token = await taxService.login(username, password);
    if (token) {
      return res.json({ success: true, message: 'Đăng nhập thành công!', token });
    }

    return res.status(401).json({ success: false, message: 'Đăng nhập thất bại!' });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi server khi đăng nhập',
      error: error.response?.data || error.message,
    });
  }
});

/**
 * @route   POST /api/tax/sync
 * @desc    Kiểm tra hóa đơn mới từ cổng thuế và cập nhật DB + tồn kho ngay
 * @body    { days?: number } (mặc định 2 ngày)
 */
router.post('/sync', async (req, res) => {
  if (isSyncingInvoices) {
    return res.status(409).json({
      success: false,
      message: 'Đang có tiến trình đồng bộ hóa đơn chạy, vui lòng thử lại sau ít phút!',
    });
  }

  isSyncingInvoices = true;
  try {
    taxService.loadSavedToken();
    const days = req.body?.days ?? req.query?.days ?? 2;
    const summary = await syncAllInvoices(days);

    return res.json({
      success: true,
      message: 'Kiểm tra và đồng bộ hóa đơn hoàn tất!',
      data: summary,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi khi kiểm tra và đồng bộ hóa đơn mới',
      error: error.response?.data || error.message,
    });
  } finally {
    isSyncingInvoices = false;
  }
});

/**
 * @route   GET /api/tax/invoices/sold
 * @desc    Lấy danh sách hóa đơn bán ra
 * @query   fromDate, toDate, size, sort
 */
router.get('/invoices/sold', async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;

    if (!taxService.token) {
      return res.status(401).json({ success: false, message: 'Chưa đăng nhập hoặc token đã hết hạn. Vui lòng gọi API /login trước!' });
    }

    const invoices = await taxService.getSoldInvoices(fromDate || null, toDate || null);
    return res.json({ success: true, total: invoices.length, data: invoices });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi khi lấy hóa đơn bán ra',
      error: error.response?.data || error.message,
    });
  }
});

/**
 * @route   GET /api/tax/invoices/purchase
 * @desc    Lấy danh sách hóa đơn mua vào
 * @query   fromDate, toDate, size, sort
 */
router.get('/invoices/purchase', async (req, res) => {
  try {
    const { fromDate, toDate, size, sort } = req.query;

    if (!taxService.token) {
      return res.status(401).json({ success: false, message: 'Chưa đăng nhập hoặc token đã hết hạn!' });
    }

    const invoices = await taxService.getPurchaseInvoices(
      fromDate || null,
      toDate || null,
      size ? parseInt(size, 10) : 15,
      sort || 'tdlap:desc'
    );

    return res.json({ success: true, total: invoices.length, data: invoices });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi khi lấy hóa đơn mua vào',
      error: error.response?.data || error.message,
    });
  }
});

/**
 * @route   GET /api/tax/invoices/cash-register
 * @desc    Lấy danh sách hóa đơn máy tính tiền (SCO)
 * @query   fromDate, toDate, ttxly, size, sort
 */
router.get('/invoices/cash-register', async (req, res) => {
  try {
    const { fromDate, toDate, ttxly, size, sort } = req.query;

    if (!taxService.token) {
      return res.status(401).json({ success: false, message: 'Chưa đăng nhập hoặc token đã hết hạn!' });
    }

    const invoices = await taxService.getPurchaseFromCashRegister(
      fromDate || null,
      toDate || null,
      ttxly ? parseInt(ttxly, 10) : 8,
      size ? parseInt(size, 10) : 15,
      sort || 'tdlap:desc'
    );

    return res.json({ success: true, total: invoices.length, data: invoices });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi khi lấy hóa đơn máy tính tiền',
      error: error.response?.data || error.message,
    });
  }
});

/**
 * @route   GET /api/tax/invoices/detail
 * @desc    Lấy thông tin chi tiết một hóa đơn cụ thể
 * @query   nbmst, khhdon, shdon, khmshdon, type ('sold' | 'purchase' | 'sco')
 */
router.get('/invoices/detail', async (req, res) => {
  try {
    const { nbmst, khhdon, shdon, khmshdon, type } = req.query;

    if (!nbmst || !khhdon || !shdon || !khmshdon) {
      return res.status(400).json({ success: false, message: 'Thiếu thông tin bắt buộc: nbmst, khhdon, shdon, khmshdon!' });
    }

    if (!taxService.token) {
      return res.status(401).json({ success: false, message: 'Chưa đăng nhập hoặc token đã hết hạn!' });
    }

    const detail = await taxService.getInvoiceDetail(nbmst, khhdon, shdon, khmshdon, type || 'sold');
    return res.json({ success: true, data: detail });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi khi lấy chi tiết hóa đơn',
      error: error.response?.data || error.message,
    });
  }
});

/**
 * @route   POST /api/tax/invoices/relative
 * @desc    Lấy danh sách hóa đơn liên quan (thay thế, điều chỉnh...)
 * @body    nbmst, khmshdon, khhdon, shdon, type ('sold' | 'purchase' | 'sco')
 */
router.post('/invoices/relative', async (req, res) => {
  try {
    const { nbmst, khmshdon, khhdon, shdon, type } = req.body;

    if (!nbmst || !khmshdon || !khhdon || !shdon) {
      return res.status(400).json({ success: false, message: 'Thiếu thông tin bắt buộc: nbmst, khmshdon, khhdon, shdon!' });
    }

    if (!taxService.token) {
      return res.status(401).json({ success: false, message: 'Chưa đăng nhập hoặc token đã hết hạn!' });
    }

    let relatives = [];
    if (type === 'sco') {
      relatives = await taxService.getScoRelativeInvoices(nbmst, khmshdon, khhdon, shdon);
    } else {
      relatives = await taxService.getRelativeInvoices(nbmst, khmshdon, khhdon, shdon, type || 'sold');
    }

    return res.json({ success: true, total: relatives.length, data: relatives });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Lỗi khi lấy hóa đơn liên quan',
      error: error.response?.data || error.message,
    });
  }
});

module.exports = router;