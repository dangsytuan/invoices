const { PrismaClient, InvoiceType } = require('@prisma/client');

const prisma = new PrismaClient();

class TaxDbService {
  /**
   * Lưu hoặc cập nhật hóa đơn từ CQT, đồng thời tự động cập nhật kho hàng và ánh xạ sản phẩm.
   * @param {Object} invoiceData - Dữ liệu chung của hóa đơn (khmshdon, khhdon, shdon, nbmst, nmmst, type, tdlap, v.v.)
   * @param {Array} detailsData - Mảng chi tiết hàng hóa (stt, ten, dvtinh, sluong, dgia, thtien, tsuat, ...)
   */
  async saveAndProcessInvoice(invoiceData, detailsData = []) {
    return await prisma.$transaction(async (tx) => {
      // 1. Tạo hoặc cập nhật Hóa đơn chính
      // Sử dụng upsert dựa trên bộ khóa định danh hóa đơn (Mẫu số, Ký hiệu, Số hóa đơn, MST người bán)
      const existingInvoice = await tx.invoice.findFirst({
        where: {
          nbmst: invoiceData.nbmst,
          khmshdon: invoiceData.khmshdon,
          khhdon: invoiceData.khhdon,
          shdon: invoiceData.shdon,
        }
      });

      let invoice;
      if (existingInvoice) {
        // Nếu đã tồn tại, cập nhật lại thông tin & xóa các detail cũ để ghi nhận lại bản mới nhất
        await tx.invoiceDetail.deleteMany({ where: { invoiceId: existingInvoice.id } });
        await tx.stockTransaction.deleteMany({ where: { invoiceId: existingInvoice.id } });

        invoice = await tx.invoice.update({
          where: { id: existingInvoice.id },
          data: {
            ...invoiceData,
            details: {
              create: detailsData.map(d => ({
                stt: d.stt,
                ten: d.ten,
                dvtinh: d.dvtinh,
                sluong: d.sluong,
                dgia: d.dgia,
                thtien: d.thtien,
                tsuat: d.tsuat ?? 0,
                ltsuat: d.ltsuat,
                stckhau: d.stckhau ?? 0
              }))
            }
          },
          include: { details: true }
        });
      } else {
        // Tạo mới hoàn toàn
        invoice = await tx.invoice.create({
          data: {
            ...invoiceData,
            details: {
              create: detailsData.map(d => ({
                stt: d.stt,
                ten: d.ten,
                dvtinh: d.dvtinh,
                sluong: d.sluong,
                dgia: d.dgia,
                thtien: d.thtien,
                tsuat: d.tsuat ?? 0,
                ltsuat: d.ltsuat,
                stckhau: d.stckhau ?? 0
              }))
            }
          },
          include: { details: true }
        });
      }

      // 2. Xử lý nghiệp vụ Kho (Stock Transaction) & Ánh xạ sản phẩm (Product Alias)
      for (const detail of invoice.details) {
        let productId = null;

        // B1: Tìm kiếm xem tên hàng trên hóa đơn đã được ánh xạ (map) với Product nào chưa qua ProductAlias
        const alias = await tx.productAlias.findFirst({
          where: { name: detail.ten }
        });

        if (alias) {
          productId = alias.productId;
        } else {
          // Nếu chưa map, tự động tạo mới một Product cơ bản kèm Alias để lần sau nhận diện tự động
          const newProduct = await tx.product.create({
            data: {
              name: detail.ten,
              unit: detail.dvtinh,
              isActive: true,
              aliases: {
                create: { name: detail.ten }
              }
            }
          });
          productId = newProduct.id;
        }

        // B2: Tạo bản ghi StockTransaction
        await tx.stockTransaction.create({
          data: {
            invoiceId: invoice.id,
            productId: productId,
            type: invoice.type, // INBOUND (Nhập) hoặc OUTBOUND (Xuất)
            productName: detail.ten,
            unit: detail.dvtinh,
            quantity: detail.sluong,
            unitPrice: detail.dgia,
            totalAmount: detail.thtien,
            transactionDate: invoice.tdlap
          }
        });

        // B3: Cập nhật số lượng tồn kho cho Product & Xử lý BOM nếu là hàng Combo (OUTBOUND)
        if (productId) {
          const product = await tx.product.findUnique({
            where: { id: productId },
            include: { components: { include: { component: true } } }
          });

          if (product) {
            if (invoice.type === InvoiceType.INBOUND) {
              // Hóa đơn Mua vào -> Tăng tồn kho
              const newImported = product.totalImported + detail.sluong;
              const newBalance = product.stockBalance + detail.sluong;
              await tx.product.update({
                where: { id: productId },
                data: {
                  totalImported: newImported,
                  stockBalance: newBalance
                }
              });
            } else if (invoice.type === InvoiceType.OUTBOUND) {
              // Hóa đơn Bán ra -> Giảm tồn kho
              const newExported = product.totalExported + detail.sluong;
              const newBalance = product.stockBalance - detail.sluong;

              await tx.product.update({
                where: { id: productId },
                data: {
                  totalExported: newExported,
                  stockBalance: newBalance
                }
              });

              // Nếu sản phẩm bán là Combo/Bộ máy ráp sẵn (isBundle = true), tự động trừ kho các linh kiện con bên trong
              if (product.isBundle && product.components && product.components.length > 0) {
                for (const comp of product.components) {
                  const deductQty = comp.quantity * detail.sluong;
                  await tx.product.update({
                    where: { id: comp.componentId },
                    data: {
                      totalExported: { increment: deductQty },
                      stockBalance: { decrement: deductQty }
                    }
                  });
                }
              }
            }
          }
        }
      }

      return invoice;
    });
  }

  /**
   * Lấy chi tiết một hóa đơn theo ID kèm theo sản phẩm và giao dịch kho
   */
  async getInvoiceById(id) {
    return await prisma.invoice.findUnique({
      where: { id },
      include: {
        details: true,
        stockTransactions: {
          include: { product: true }
        },
        relatedInvoice: true,
        childInvoices: true
      }
    });
  }

  /**
   * Truy vấn danh sách hóa đơn có phân trang và bộ lọc linh hoạt
   */
  async listInvoices(filters = {}, page = 1, pageSize = 20) {
    const skip = (page - 1) * pageSize;
    const where = {};

    if (filters.type) where.type = filters.type; // INBOUND hoặc OUTBOUND
    if (filters.nbmst) where.nbmst = filters.nbmst;
    if (filters.nmmst) where.nmmst = filters.nmmst;
    if (filters.tthai !== undefined) where.tthai = Number(filters.tthai);
    if (filters.fromDate && filters.toDate) {
      where.tdlap = {
        gte: new Date(filters.fromDate),
        lte: new Date(filters.toDate)
      };
    }

    const [total, data] = await Promise.all([
      prisma.invoice.count({ where }),
      prisma.invoice.findMany({
        where,
        include: { details: true },
        orderBy: { tdlap: 'desc' },
        skip,
        take: pageSize
      })
    ]);

    return {
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      data
    };
  }

  /**
   * Lấy danh sách tồn kho sản phẩm hiện tại
   */
  async getStockBalanceList(query = {}) {
    const where = { isActive: true };
    if (query.keyword) {
      where.OR = [
        { name: { contains: query.keyword, mode: 'insensitive' } },
        { sku: { contains: query.keyword, mode: 'insensitive' } }
      ];
    }

    return await prisma.product.findMany({
      where,
      orderBy: { stockBalance: 'asc' },
      include: { category: true }
    });
  }

  /**
   * Ánh xạ thủ công tên hàng hóa trên hóa đơn (Supplier Product Name) vào Product chuẩn
   */
  async mapProductAlias(productId, supplierProductName) {
    return await prisma.productAlias.upsert({
      where: {
        productId_name: {
          productId,
          name: supplierProductName
        }
      },
      update: {},
      create: {
        productId,
        name: supplierProductName
      }
    });
  }
}

module.exports = TaxDbService;