const { PrismaClient } = require('@prisma/client');
const TaxService = require('./src/services/TaxService');

const prisma = new PrismaClient();
const taxService = new TaxService();

async function getInvoiceByDetails({ nbmst, khmshdon, khhdon, shdon }) {
  try {
    const invoice = await prisma.invoice.findFirst({
      where: {
        nbmst: nbmst,       // Mã số thuế người bán
        khmshdon: khmshdon, // Ký hiệu mẫu số (Int)
        khhdon: khhdon,     // Ký hiệu hóa đơn (String)
        shdon: shdon,       // Số hóa đơn (Int)
      },
      include: {
        details: true,          // Lấy kèm chi tiết dòng hàng (nếu cần)
        stockTransactions: true // Lấy kèm lịch sử kho (nếu cần)
      }
    });

    if (!invoice) {
      console.log("Không tìm thấy hóa đơn phù hợp.");
      return null;
    }

    return invoice;
  } catch (error) {
    console.error("Lỗi khi truy vấn hóa đơn:", error);
    throw error;
  }
}

async function updateNewVoice(data, type, isSco = false) {
  for (const detailData of data) {
    console.log(`Đang xử lý hoá đơn: ${detailData.shdon}`);
    const existing = await prisma.invoice.findFirst({
      where: {
        nbmst: detailData.nbmst,
        khhdon: detailData.khhdon,
        shdon: Number(detailData.shdon),
        khmshdon: Number(detailData.khmshdon)
      }
    });
    if (existing) {
      console.log(`+ hoá đơn đã tồn tại: ${existing.shdon}`);
      continue; // Đổi từ return sang continue để tiếp tục vòng lặp cho hóa đơn tiếp theo
    }

    let detailType = 'sold';
    detailType = type === 'sold' ? 'sold' : 'purchase';
    detailType = isSco ? 'sco' : detailType;
    console.log(`detailType: ${detailType}`);

    await taxService.sleep(10000);

    const detail = await taxService.getInvoiceDetail(detailData.nbmst, detailData.khhdon, detailData.shdon, detailData.khmshdon, detailType);

    const invoicePayload = {
      type: type === 'sold' ? 'OUTBOUND' : 'INBOUND',
      isSco: isSco,
      nbmst: detailData.nbmst || '',
      nbten: detailData.nbten || '',
      nbdchi: detailData.nbdchi || '',
      nbsdthoai: detailData.nbsdthoai || '',
      nmmst: detailData.nmmst || '',
      nmten: detailData.nmten || '',
      nmdchi: detailData.nmdchi || '',
      nmsdthoai: detailData.nmsdthoai || '',
      khmshdon: Number(detailData.khmshdon) || 1,
      khhdon: detailData.khhdon || '',
      shdon: Number(detailData.shdon) || 0,
      hdon: detailData.hdon || '01',
      thdon: detailData.thdon || 'Hóa đơn giá trị gia tăng',
      tthai: Number(detailData.tthai) || 1,
      cqt: detailData.cqt,
      hsgcma: detailData.hsgcma,
      mhdon: detailData.mhdon,
      ncma: detailData.ncma ? new Date(detailData.ncma) : null,
      nky: detailData.nky ? new Date(detailData.nky) : null,
      tdlap: detailData.tdlap ? new Date(detailData.tdlap) : new Date(),
      dvtte: detailData.dvtte || 'VND',
      tgtcthue: Number(detailData.tgtcthue) || 0,
      tgtthue: Number(detailData.tgtthue) || 0,
      tgtttbso: Number(detailData.tgtttbso) || 0,
      tgtttbchu: detailData.tgtttbchu,
      thtttoan: detailData.thtttoan
    };

    const createNew = await prisma.invoice.create({
      data: invoicePayload
    });

    console.log(`+ đã tạo mới: ${createNew.shdon} type: ${type} isSco: ${isSco}`);
    console.log(`+ thêm sản phẩm cho: ${createNew.id}`);

    // Lưu danh sách sản phẩm chi tiết (InvoiceDetail) và kiểm tra/tạo mới trong bảng Product
    if (detail.hdhhdvu && Array.isArray(detail.hdhhdvu)) {
      for (const item of detail.hdhhdvu) {
        const productName = (item.ten || 'Hàng hóa không tên').trim();
        const unitVal = item.dvtinh || null;
        const txType = invoicePayload.type; // 'INBOUND' hoặc 'OUTBOUND'

        // 1. Kiểm tra xem sản phẩm đã tồn tại trong bảng Product chưa (không phân biệt hoa thường)
        let product = await prisma.product.findFirst({
          where: {
            name: {
              equals: productName,
              mode: 'insensitive'
            }
          }
        });

        // 2. Nếu chưa có, tiến hành tạo mới (giữ logic giống BuildProduct: chỉ tạo khi là hóa đơn mua vào INBOUND)
        if (!product) {
          if (txType === 'INBOUND') {
            product = await prisma.product.create({
              data: {
                name: productName,
                unit: unitVal,
                stockBalance: 0,
                totalImported: 0,
                totalExported: 0
              }
            });
            console.log(`+ Đã tự động tạo sản phẩm mới trong Product: ${productName}`);
          }
        }

        // 3. Tạo chi tiết hóa đơn (InvoiceDetail)
        await prisma.invoiceDetail.create({
          data: {
            invoiceId: createNew.id,
            stt: Number(item.stt) || 1,
            ten: productName,
            dvtinh: unitVal,
            sluong: Number(item.sluong) || 0,
            dgia: Number(item.dgia) || 0,
            thtien: Number(item.thtien) || 0,
            tsuat: Number(item.tsuat) || 0,
            ltsuat: item.ltsuat || String(item.tsuat),
            stckhau: Number(item.stckhau) || 0
          }
        });

        console.log(`+ cập nhật sản phẩm chi tiết: ${item.ten}`);
      }
    }

    await addProductToStockByInvoiceId(createNew.id);
  }
}

async function getNewInvoices() {
  const now = new Date();

  const fromDay = new Date();
  fromDay.setDate(now.getDate() - 30);

  const toDay = new Date(now);

  const soldInvoice = await taxService.getSoldInvoices(fromDay, toDay);
  if (soldInvoice.success === true) {
      const data = soldInvoice.data;
      await updateNewVoice(data, 'sold', false);
  }
  await taxService.sleep(10000);


  const purchases = await taxService.getPurchaseInvoices(fromDay, toDay);
  if (purchases.success === true) {
      const data = purchases.data;
      await updateNewVoice(data, 'purchase', false);
  }
  await taxService.sleep(10000);


  const purchaseCash = await taxService.getPurchaseFromCashRegister(fromDay, toDay);
  if (purchaseCash.success === true) {
      const data = purchaseCash.data;
      await updateNewVoice(data, 'purchase', true);
  }
  await taxService.sleep(10000);

}

async function BuildProduct() {
  console.log('🧹 Đang tiến hành dọn dẹp bảng Product...');
  await prisma.product.deleteMany();

  const allDetails = await prisma.invoiceDetail.findMany({
    where: {
      invoice: {
        type: 'INBOUND' // Lọc các invoiceDetail mà invoice liên quan có type là 'INBOUND'
      }
    },
    include: {
      invoice: true // Kèm theo thông tin chi tiết của invoice đó
    }
  });

  console.log(`Tìm thấy ${allDetails.length} giao dịch`);

  let bd_product = 0;
  for (const detail of allDetails) {
      const productName = detail.ten.trim();
      const unitVal = detail.dvtinh || null;
      const txType = detail.invoice.type; // 'INBOUND' hoặc 'OUTBOUND'

      // Tìm xem sản phẩm đã tồn tại trong DB chưa
      let product = await prisma.product.findFirst({
        where: {
          name: {
            equals: productName, // Khớp chính xác chuỗi đã trim
            mode: 'insensitive'  // Không phân biệt hoa thường (A == a)
          }
        }
      });

      // Nếu sản phẩm chưa tồn tại:
      if (!product) {
        // CHỈ TẠO MỚI PRODUCT NẾU ĐÂY LÀ HÓA ĐƠN MUA VÀO (INBOUND)
        if (txType === 'INBOUND') {
          product = await prisma.product.create({
            data: {
              name: productName,
              unit: unitVal,
              stockBalance: 0,
              totalImported: 0,
              totalExported: 0
            }
          });

          bd_product++;

        }
      }
    }

    console.log(`đã thêm ${bd_product} sản phẩm mới`);
}

async function BuildStock() {
  console.log('🧹 Đang tiến hành dọn dẹp bảng StockTransaction...');
  await prisma.stockTransaction.deleteMany();

  const allDetails = await prisma.invoiceDetail.findMany({
    include: {
      invoice: true
    }
  });

  console.log(`Tìm thấy ${allDetails.length} giao dịch`);

  let bd_product = 0;
  for (const detail of allDetails) {
    const productName = detail.ten.trim();
    const unitVal = detail.dvtinh || null;
    const txType = detail.invoice.type; // 'INBOUND' hoặc 'OUTBOUND'

    await prisma.stockTransaction.create({
        data: {
          invoiceId: detail.invoiceId,
          type: txType,
          productName: detail.ten,
          unit: detail.dvtinh,
          quantity: detail.sluong,
          unitPrice: detail.dgia,
          totalAmount: detail.thtien,
          transactionDate: detail.invoice.tdlap
        }
    });

    bd_product++;

  }

  console.log(`đã thêm ${bd_product} sản phẩm mới`);
}

// Gán mã liên kết cho hàng hoá dịch vụ
async function StockLinked() {
  console.log('Tạo mã liên kết cho Stock bắt đầu...');

  // 1. Lấy tất cả các giao dịch chưa có productId
  const stockTrans = await prisma.stockTransaction.findMany({
    where: {
      productId: null
    },
    select: { id: true, productName: true }
  });

  if (stockTrans.length === 0) {
    console.log('Không có giao dịch nào cần liên kết.');
    return;
  }

  let linkedCount = 0;

  // 2. Duyệt qua từng giao dịch để tìm kiếm khớp chính xác từ Product hoặc ProductAlias
  for (const trans of stockTrans) {
    const rawName = trans.productName.trim();
    const lowerName = rawName.toLowerCase();

    let matchedProductId = null;

    // Bước A: Thử tìm khớp chính xác với tên chuẩn trong bảng Product trước
    const product = await prisma.product.findFirst({
      where: {
        name: {
          equals: rawName,
          mode: 'insensitive' // Không phân biệt chữ hoa/thường (nếu Database hỗ trợ, ví dụ PostgreSQL)
        }
      },
      select: { id: true }
    });

    if (product) {
      matchedProductId = product.id;
    } else {
      // Bước B: Nếu không tìm thấy ở Product, tìm trong bảng ProductAlias (tên khác từ nhà cung cấp)
      const alias = await prisma.productAlias.findFirst({
        where: {
          name: {
            equals: rawName,
            mode: 'insensitive'
          }
        },
        select: { productId: true }
      });

      if (alias) {
        matchedProductId = alias.productId;
      }
    }

    // 3. Nếu tìm thấy mã sản phẩm phù hợp, tiến hành cập nhật giao dịch
    if (matchedProductId) {
      await prisma.stockTransaction.update({
        where: { id: trans.id },
        data: { productId: matchedProductId }
      });

      linkedCount++;
    }
  }

  console.log(`\nHoàn tất! Đã liên kết thành công ${linkedCount}/${stockTrans.length} giao dịch.`);
}

async function BuildProductAndStockTransaction() {
  try{

    console.log('🧹 Đang tiến hành dọn dẹp bảng StockTransaction và Product...');
    await prisma.$transaction([
      prisma.stockTransaction.deleteMany(), // Xóa giao dịch kho trước
      prisma.product.deleteMany(),         // Sau đó mới xóa sản phẩm
    ]);

    const allDetails = await prisma.invoiceDetail.findMany({
      include: {
        invoice: true 
      }
    });

    console.log(`Tổng nhập/xuất: ${allDetails.length}`);

    let bd_product = 0;
    let bd_stock = 0;

    for (const detail of allDetails) {
      const productName = detail.ten.trim();
      const unitVal = detail.dvtinh || null;
      const txType = detail.invoice.type; // 'INBOUND' hoặc 'OUTBOUND'

      // Tìm xem sản phẩm đã tồn tại trong DB chưa
      let product = await prisma.product.findFirst({
        where: { name: productName }
      });

      // Nếu sản phẩm chưa tồn tại:
      if (!product) {
        // CHỈ TẠO MỚI PRODUCT NẾU ĐÂY LÀ HÓA ĐƠN MUA VÀO (INBOUND)
        if (txType === 'INBOUND') {
          product = await prisma.product.create({
            data: {
              name: productName,
              unit: unitVal,
              stockBalance: 0,
              totalImported: 0,
              totalExported: 0
            }
          });

          bd_product++;

        }
      }

      // Tạo lịch sử giao dịch kho (StockTransaction) cho cả INBOUND và OUTBOUND
      await prisma.stockTransaction.create({
        data: {
          invoiceId: detail.invoiceId,
          productId: product?.id || null,
          type: txType,
          productName: detail.ten,
          unit: detail.dvtinh,
          quantity: detail.sluong,
          unitPrice: detail.dgia,
          totalAmount: detail.thtien,
          transactionDate: detail.invoice.tdlap
        }
      });

      bd_stock++;
    }

    console.log(`đã thêm ${bd_product} sản phẩm mới, ${bd_stock} giao dịch`);

  }catch(err){
    console.log(`BuildProductTable Err: ${err.message}`);
  }
  

}

async function BuildComboBK() {
  console.log('Đang kiểm tra giao dịch...');
  
  const stockTrans = await prisma.stockTransaction.findMany({
    where: {
      productId: null,
      type: 'OUTBOUND',
      productName: {
        contains: 'Bộ máy tính để bàn',
        mode: 'insensitive' // Không phân biệt hoa thường (hỗ trợ tốt trên PostgreSQL)
      }
    }
  });

  console.log(`Tìm thấy ${stockTrans.length} giao dịch`);
  return;

  // 2. Lấy toàn bộ danh sách sản phẩm chuẩn trong hệ thống một lần duy nhất
  const allProducts = await prisma.product.findMany({
    select: { id: true, sku: true, name: true, unit: true }
  });

  let matchedCount = 0; // Đếm số giao dịch khớp được với sản phẩm lẻ
  let unmatchedCount = 0; // Đếm số giao dịch không tìm thấy

  // 3. Duyệt qua từng giao dịch chưa liên kết để kiểm tra xem có sản phẩm lẻ không
  for (const trans of stockTrans) {
    // Kiểm tra xem tên sản phẩm trong giao dịch (trans.productName) có chứa hoặc trùng với sản phẩm nào trong DB không
    const foundProduct = allProducts.find(p => {
      // Kiểm tra nếu 1 trong 2 bị null/undefined thì bỏ qua để tránh crash app
      if (!trans.productName || !p.name) return false;

      // So sánh tuyệt đối sau khi đã cắt khoảng trắng thừa và đồng bộ chữ thường
      return trans.productName.trim().toLowerCase() === p.name.trim().toLowerCase();
    });
    if (foundProduct) {
      matchedCount++;
      console.log(`[KHỚP] Giao dịch: "${trans.productName}" ---> Trùng với sản phẩm: "${foundProduct.name}"`);
      
      // (Tùy chọn) Nếu bạn muốn update luôn productId vào database cho giao dịch này:
      /*
      await prisma.stockTransaction.update({
        where: { id: trans.id },
        data: { productId: foundProduct.id }
      });
      */
    } else {
      unmatchedCount++;
      console.log(`[KHÔNG TÌM THẤY] Giao dịch: "${trans.productName}"`);
    }
  }

  console.log(`\n--- TỔNG KẾT ---`);
  console.log(`Tổng số giao dịch chưa liên kết: ${stockTrans.length}`);
  console.log(`- Số giao dịch CÓ THỂ map với sản phẩm lẻ: ${matchedCount}`);
  console.log(`- Số giao dịch KHÔNG tìm thấy sản phẩm tương ứng: ${unmatchedCount}`);
}

async function BuildCombo() {
  console.log('Đang kiểm tra và xử lý giao dịch xuất kho combo...');
  
  // 1. Lấy các giao dịch OUTBOUND chưa có productId và có chứa từ khóa bộ máy tính
  const stockTrans = await prisma.stockTransaction.findMany({
    where: {
      productId: null,
      type: 'OUTBOUND',
      OR: [
        { productName: { contains: 'Bộ máy tính để bàn', mode: 'insensitive' } },
        { productName: { contains: 'Bộ máy vi tính để bàn', mode: 'insensitive' } }
      ]
    },
    include: {
      invoice: true // Lấy kèm thông tin hóa đơn nếu cần
    }
  });

  console.log(`Tìm thấy ${stockTrans.length} giao dịch combo cần xử lý.`);

  let bd_product = 0;

  for (const trans of stockTrans) {
    // Lấy tên gốc của combo từ trans.productName
    const rawComboName = trans.productName ? trans.productName.trim() : "";
    const unitVal = trans.unit || "Bộ";

    if (!rawComboName) continue;

    // 2. Tìm hoặc Tạo mới sản phẩm COMBO trong bảng Product
    let bundleProduct = await prisma.product.findFirst({
      where: {
        name: {
          equals: rawComboName,
          mode: 'insensitive'
        }
      }
    });

    if (!bundleProduct) {
      bundleProduct = await prisma.product.create({
        data: {
          name: rawComboName,
          unit: unitVal,
          isBundle: true, // Đánh dấu đây là sản phẩm dạng combo
          stockBalance: 0,
          totalImported: 0,
          totalExported: 0
        }
      });
      bd_product++;
    }

    // 3. Cập nhật ngược lại productId cho giao dịch stockTransaction trỏ vào sản phẩm combo này
    await prisma.stockTransaction.update({
      where: { id: trans.id },
      data: { productId: bundleProduct.id }
    });

    // 4. Bóc tách các linh kiện lẻ nằm bên trong chuỗi tên combo
    const componentParts = parseComponentsFromComboString(rawComboName);

    // 5. Xử lý từng linh kiện lẻ: Tìm trong DB -> Tạo mới nếu chưa có -> Gắn vào bảng ProductComponent
    for (const compName of componentParts) {
      const cleanCompName = compName.trim();

      // Tìm linh kiện lẻ trong DB
      let componentProduct = await prisma.product.findFirst({
        where: {
          name: {
            equals: cleanCompName,
            mode: 'insensitive'
          },
          isBundle: false // Chỉ tìm các linh kiện đơn lẻ
        }
      });

      // Nếu linh kiện chưa có trong hệ thống, tự động tạo mới
      if (!componentProduct) {
        console.log(`Không tìm thấy ${cleanCompName}`);
        continue;
        /*
        componentProduct = await prisma.product.create({
          data: {
            name: cleanCompName,
            unit: "Cái",
            isBundle: false,
            stockBalance: 0
          }
        });
        */
      }

      // 6. Liên kết linh kiện vào Combo thông qua bảng ProductComponent (Tránh lỗi trùng lặp bằng upsert)
      await prisma.productComponent.upsert({
        where: {
          bundleId_componentId: {
            bundleId: bundleProduct.id,
            componentId: componentProduct.id
          }
        },
        update: {
          quantity: 1 // Hoặc tăng số lượng nếu xuất hiện nhiều lần
        },
        create: {
          bundleId: bundleProduct.id,
          componentId: componentProduct.id,
          quantity: 1
        }
      });
    }
  }

  console.log(`Hoàn tất! Đã tạo mới ${bd_product} sản phẩm combo và map các linh kiện thành công.`);
}

// Hàm phụ trợ giúp bóc tách chuỗi linh kiện bên trong ngoặc hoặc dấu chấm phẩy của hóa đơn
function parseComponentsFromComboString(rawString) {
  // 1. Lấy nội dung nằm bên trong cặp ngoặc đơn chính của chuỗi
  // Sử dụng regex để tìm cặp ngoặc ngoài cùng, tránh bị nhầm với ngoặc con (như (16g X2))
  const firstOpen = rawString.indexOf('(');
  const lastClose = rawString.lastIndexOf(')');
  
  if (firstOpen === -1 || lastClose === -1 || lastClose <= firstOpen) {
    return [];
  }

  const innerContent = rawString.substring(firstOpen + 1, lastClose);

  // 2. Tách các sản phẩm dựa trên các ký tự phân cách (; hoặc / hoặc các trường hợp đặc biệt)
  // Lưu ý: Tránh tách nhầm dấu '-' nằm trong tên model (ví dụ: i7-14700KF, RTX-3050)
  // Ta sẽ tách chủ yếu bằng dấu ';' và dấu '/', hoặc phân tách linh hoạt:
  let parts = innerContent
    .split(/;|\//) // Tách theo dấu chấm phẩy hoặc dấu gạch chéo
    .map(item => item.trim())
    .filter(item => item.length > 3); // Lọc bỏ các khoảng trắng hoặc ký tự rác rưởi

  return parts;
}

async function inventory() {
  console.log('🔄 Bắt đầu quá trình tính toán lại tồn kho (Hỗ trợ Combo khi Xuất)...');

  try {
    // 1. Reset lại toàn bộ các giá trị tồn kho, tổng nhập, tổng xuất về 0 cho tất cả sản phẩm
    console.log('🧹 Đang reset lại các giá trị trong bảng Product về 0...');
    await prisma.product.updateMany({
      data: {
        totalImported: 0,
        totalExported: 0,
        stockBalance: 0,
      },
    });

    // 2. Lấy tất cả các giao dịch hợp lệ kèm thông tin Product (để check isBundle) 
    // và thông tin linh kiện bên trong nếu là Combo (components)
    const validTransactions = await prisma.stockTransaction.findMany({
      where: {
        productId: {
          not: null,
        },
        invoice: {
          tthai: {
            // in: [1, 2], // Chỉ lấy hóa đơn có status là 1 hoặc 2
            notIn: [3, 4, 5, 6]
          },
        },
      },
      select: {
        productId: true,
        type: true,      // 'INBOUND' (Nhập) hoặc 'OUTBOUND' (Xuất)
        quantity: true,  // Số lượng giao dịch
        product: {
          select: {
            isBundle: true,
            components: {
              select: {
                componentId: true,
                quantity: true, // Số lượng linh kiện có trong 1 bộ combo
              },
            },
          },
        },
      },
    });

    console.log(`📊 Tìm thấy ${validTransactions.length} giao dịch hợp lệ để tính toán.`);

    // 3. Gom nhóm (Aggregate) số liệu cộng dồn vào một Object trên RAM
    // Cấu trúc map: { [productId]: { imported: 0, exported: 0 } }
    const productStats = {};

    // Hàm phụ trợ để khởi tạo cấu trúc nếu chưa có
    const ensureProductStats = (id) => {
      if (!productStats[id]) {
        productStats[id] = { imported: 0, exported: 0 };
      }
    };

    for (const tx of validTransactions) {
      const pId = tx.productId;
      const qty = tx.quantity || 0;
      const productInfo = tx.product;

      if (!productInfo) continue;

      if (tx.type === 'INBOUND') {
        // --- HÀNG NHẬP ---
        // Nhập không tính combo: Nhập sản phẩm nào cộng dồn cho chính sản phẩm đó
        ensureProductStats(pId);
        productStats[pId].imported += qty;

      } else if (tx.type === 'OUTBOUND') {
        // --- HÀNG XUẤT ---
        if (productInfo.isBundle && productInfo.components && productInfo.components.length > 0) {
          // Nếu sản phẩm xuất là COMBO -> Bung ra trừ kho các linh kiện bên trong
          for (const comp of productInfo.components) {
            const componentId = comp.componentId;
            // Số lượng xuất linh kiện = Số lượng bán combo * Định mức linh kiện trong 1 bộ
            const exportedQtyForComponent = qty * (comp.quantity || 1);

            ensureProductStats(componentId);
            productStats[componentId].exported += exportedQtyForComponent;
          }
        } else {
          // Nếu là sản phẩm đơn lẻ bình thường -> Trừ trực tiếp số lượng xuất của sản phẩm đó
          ensureProductStats(pId);
          productStats[pId].exported += qty;
        }
      }
    }

    // 4. Duyệt qua từng sản phẩm đã gom nhóm và cập nhật vào Database
    let updatedCount = 0;
    for (const [productId, stats] of Object.entries(productStats)) {
      const totalImported = stats.imported;
      const totalExported = stats.exported;
      const stockBalance = totalImported - totalExported; // Tồn kho = Tổng nhập - Tổng xuất

      await prisma.product.update({
        where: { id: productId },
        data: {
          totalImported: totalImported,
          totalExported: totalExported,
          stockBalance: stockBalance,
        },
      });

      updatedCount++;
    }

    console.log(`✅ Hoàn tất! Đã cập nhật lại tồn kho thành công cho ${updatedCount} sản phẩm/linh kiện.`);
  } catch (error) {
    console.error('❌ Lỗi khi tính toán lại tồn kho:', error);
  }
}

async function UpdateRelationInvoices() {

  const invoices = await prisma.invoice.findMany({
    where: {
      tthai: {
        not: 1 // tthai khác 1
      },
      // relNbmst: null,    // MST liên quan là null
      // relKhmshdon: null, // Mẫu số liên quan là null
      // relKhhdon: null,   // Ký hiệu liên quan là null
      // relShdon: null     // Số hóa đơn liên quan là null
      relatedInvoiceId: null
    }
  });

  console.log(`Tìm thấy ${invoices.length} hoá đơn`);

  for(const detail of invoices){
    if(detail.isSco){

    }else{
      const type = detail.type === 'INBOUND' ? 'sold' : 'purchase';

      taxService.sleep(10000);
      const relInvoice = await taxService.getRelativeInvoices(detail.nbmst, detail.khmshdon, detail.khhdon, detail.shdon, type);

      if(relInvoice){

        console.log(`Lấy thông tin hoá đơn liên quan từ database`);

        const invoice = await prisma.invoice.findFirst({
          where: {
            nbmst: relInvoice[0].nbmst,
            khmshdon: relInvoice[0].khmshdon,
            khhdon: relInvoice[0].khhdon,
            shdon: relInvoice[0].shdon
          }
        });
        if(invoice){

          console.log(`Update thông tin hoá đơn hiện tại: ${detail.id}`);
        
          const updateCurrentInvoice = await prisma.invoice.update({
            where: {
              id: detail.id
            },
            data: {
              relNbmst: relInvoice[0].nbmst,
              relKhmshdon: relInvoice[0].khmshdon,
              relKhhdon: relInvoice[0].khhdon,
              relShdon: relInvoice[0].shdon,
              relatedInvoiceId: invoice.id
            }
          });

          console.log(`+ Update ${updateCurrentInvoice.shdon} OK`);

          console.log('Cập nhật trạng thái hoá đơn liên quan trong database');
          const updateStatusInvoice = await prisma.invoice.update({
            where: {
              id: invoice.id
            },
            data: {
              tthai: relInvoice[0].tthai
            }
          });
          console.log(`+ Update ${updateStatusInvoice.shdon} OK`);
        }else{
          console.log('Không tìm thấy hoá đơn liên quan trong database');
        }
      }
    }
    
  }

}

async function mergeProducts(keepProductId, duplicateProductIds) {
  console.log(`🚀 Bắt đầu gộp các sản phẩm vào sản phẩm chính ID: ${keepProductId}`);

  try {
    // 1. Lấy thông tin sản phẩm giữ lại
    const targetProduct = await prisma.product.findUnique({
      where: { id: keepProductId }
    });

    if (!targetProduct) {
      throw new Error(`Không tìm thấy sản phẩm chính với ID: ${keepProductId}`);
    }

    // Lấy danh sách các sản phẩm cần gộp (loại trừ sản phẩm giữ lại nếu lỡ truyền vào)
    const duplicates = await prisma.product.findMany({
      where: {
        id: { in: duplicateProductIds, not: keepProductId }
      },
      include: {
        stockTransactions: true,
        components: true,
        usedInBundles: true
      }
    });

    if (duplicates.length === 0) {
      console.log('⚠️ Không có sản phẩm trùng lặp nào hợp lệ để gộp.');
      return;
    }

    let extraImported = 0;
    let extraExported = 0;

    // Tập hợp danh sách tên cần đưa vào bảng ProductAlias
    const aliasesToAdd = new Set();

    for (const dup of duplicates) {
      // Cộng dồn thông số kho
      extraImported += dup.totalImported || 0;
      extraExported += dup.totalExported || 0;

      // Thêm tên chính của sản phẩm bị gộp vào danh sách alias tiềm năng
      if (dup.name) {
        aliasesToAdd.add(dup.name.trim());
      }

      // Lấy các alias hiện có của sản phẩm bị gộp để mang sang sản phẩm mới
      const existingAliases = await prisma.productAlias.findMany({
        where: { productId: dup.id },
        select: { name: true }
      });
      existingAliases.forEach(a => aliasesToAdd.add(a.name.trim()));

      // 2. Cập nhật StockTransaction: chuyển productId từ sản phẩm cũ sang sản phẩm chính
      if (dup.stockTransactions.length > 0) {
        await prisma.stockTransaction.updateMany({
          where: { productId: dup.id },
          data: { productId: keepProductId }
        });
      }

      // 3. Xử lý liên kết Combo (ProductComponent) tránh vi phạm ràng buộc
      // 3.1. Nếu sản phẩm bị gộp đang là linh kiện trong các bộ combo khác (usedInBundles)
      for (const cb of dup.usedInBundles) {
        const existingComp = await prisma.productComponent.findUnique({
          where: {
            bundleId_componentId: {
              bundleId: cb.bundleId,
              componentId: keepProductId
            }
          }
        });

        if (!existingComp) {
          await prisma.productComponent.update({
            where: { id: cb.id },
            data: { componentId: keepProductId }
          });
        } else {
          // Nếu sản phẩm giữ lại đã có trong combo đó rồi thì xóa bản ghi thừa của sản phẩm cũ
          await prisma.productComponent.delete({ where: { id: cb.id } });
        }
      }

      // 3.2. Nếu sản phẩm bị gộp là một bộ combo chứa các linh kiện bên trong (components)
      for (const comp of dup.components) {
        const existingParentComp = await prisma.productComponent.findUnique({
          where: {
            bundleId_componentId: {
              bundleId: keepProductId,
              componentId: comp.componentId
            }
          }
        });

        if (!existingParentComp) {
          await prisma.productComponent.update({
            where: { id: comp.id },
            data: { bundleId: keepProductId }
          });
        } else {
          await prisma.productComponent.delete({ where: { id: comp.id } });
        }
      }
    }

    // 4. Cập nhật lại tổng kho cho sản phẩm giữ lại
    const newTotalImported = (targetProduct.totalImported || 0) + extraImported;
    const newTotalExported = (targetProduct.totalExported || 0) + extraExported;
    const newStockBalance = newTotalImported - newTotalExported;

    await prisma.product.update({
      where: { id: keepProductId },
      data: {
        totalImported: newTotalImported,
        totalExported: newTotalExported,
        stockBalance: newStockBalance
      }
    });

    // 5. Thêm các tên cũ vào ProductAlias của sản phẩm chính (có kiểm tra tồn tại)
    for (const aliasName of aliasesToAdd) {
      // Bỏ qua nếu tên alias trùng hoàn toàn với tên chuẩn hiện tại của sản phẩm giữ lại
      if (aliasName.toLowerCase() === targetProduct.name.trim().toLowerCase()) {
        continue;
      }

      // Kiểm tra xem alias này đã tồn tại trong hệ thống chưa (tránh lỗi unique constraint)
      const existingAlias = await prisma.productAlias.findFirst({
        where: {
          name: {
            equals: aliasName,
            mode: 'insensitive'
          }
        }
      });

      if (!existingAlias) {
        await prisma.productAlias.create({
          data: {
            productId: keepProductId,
            name: aliasName
          }
        });
        console.log(`➕ Đã thêm alias mới: "${aliasName}"`);
      }
    }

    // 6. Xóa các sản phẩm trùng lặp sau khi đã chuyển dịch toàn bộ dữ liệu an toàn
    const duplicateIds = duplicates.map(d => d.id);
    await prisma.product.deleteMany({
      where: { id: { in: duplicateIds } }
    });

    console.log(`✅ Gộp thành công ${duplicateIds.length} sản phẩm vào sản phẩm chính (ID: ${keepProductId})!`);

    // (Tùy chọn) Gọi lại hàm tính tồn kho để đảm bảo số liệu khớp tuyệt đối với StockTransaction thực tế
    // await inventory();

  } catch (error) {
    console.error('❌ Lỗi trong quá trình gộp sản phẩm:', error);
  }
}

async function debugBundleExports() {
  const targetComponentId = "4765dbad-3917-4e6c-86f7-79c6ef37ab45";

  console.log('🔍 Đang quét toàn bộ giao dịch xuất kho (OUTBOUND) để tìm linh kiện trong Combo...');

  // Lấy tất cả giao dịch OUTBOUND có liên kết sản phẩm và hóa đơn
  const outboundTx = await prisma.stockTransaction.findMany({
    where: {
      type: 'OUTBOUND',
      productId: { not: null }
    },
    include: {
      invoice: { 
        select: { 
          shdon: true,   // Số hóa đơn
          tthai: true    // Trạng thái hóa đơn trong DB
        } 
      },
      product: {
        select: {
          name: true,
          isBundle: true,
          components: {
            select: { componentId: true, quantity: true }
          }
        }
      }
    }
  });

  let totalContributed = 0;
  let matchCount = 0;

  outboundTx.forEach((tx, index) => {
    const prod = tx.product;
    if (!prod) return;

    // Trường hợp 1: Sản phẩm xuất là Combo và chứa CPU này bên trong
    if (prod.isBundle && prod.components) {
      const matchComp = prod.components.find(c => c.componentId === targetComponentId);
      if (matchComp) {
        matchCount++;
        const subQty = (tx.quantity || 0) * (matchComp.quantity || 1);
        totalContributed += subQty;
        console.log(`\n[Combo Match #${matchCount}] Giao dịch ID: ${tx.id}`);
        console.log(`  - Tên Combo: ${prod.name}`);
        console.log(`  - Hóa đơn liên kết: #${tx.invoice?.shdon}`);
        console.log(`  - Trạng thái tthai trong DB: ${tx.invoice?.tthai}`);
        console.log(`  - Số lượng bán Combo: ${tx.quantity} | Định mức CPU/Bộ: ${matchComp.quantity}`);
        console.log(`  - ➔ Đóng góp vào Tổng xuất của CPU: +${subQty}`);
      }
    } 
    // Trường hợp 2: Xuất trực tiếp sản phẩm này (nếu có)
    else if (tx.productId === targetComponentId) {
      matchCount++;
      totalContributed += (tx.quantity || 0);
      console.log(`\n[Direct Match #${matchCount}] Giao dịch ID: ${tx.id}`);
      console.log(`  - Hóa đơn liên kết: #${tx.invoice?.shdon}`);
      console.log(`  - Trạng thái tthai trong DB: ${tx.invoice?.tthai}`);
      console.log(`  - Số lượng xuất trực tiếp: ${tx.quantity}`);
    }
  });

  console.log(`\n========================================`);
  console.log(`📊 Tổng số giao dịch xuất chứa CPU này: ${matchCount}`);
  console.log(`📈 Tổng số lượng xuất cộng dồn tính ra: ${totalContributed}`);
  console.log(`========================================`);
}

async function addProductToStockByInvoiceId(invoiceId) {
  try {
    // 1. Lấy thông tin hóa đơn kèm theo chi tiết
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        details: true
      },
    });

    if (!invoice) {
      throw new Error(`Không tìm thấy hóa đơn với ID: ${invoiceId}`);
    }

    const products = invoice?.details;

    for (const detail of products) {
      // 2. Kiểm tra xem StockTransaction cho sản phẩm này trong hóa đơn đã tồn tại chưa
      const trans = await prisma.stockTransaction.findFirst({
        where: {
          invoiceId: invoiceId,
          productName: detail.ten,
          quantity: detail.sluong,
          unitPrice: detail.dgia
        }
      });

      if (trans) {
        continue; // Đã tồn tại thì bỏ qua
      }

      // 3. Xử lý tìm kiếm productId dựa trên Product hoặc ProductAlias
      const rawName = detail.ten.trim();
      let matchedProductId = null;

      // Bước A: Tìm khớp chính xác với tên chuẩn trong bảng Product
      const product = await prisma.product.findFirst({
        where: {
          name: {
            equals: rawName,
            mode: 'insensitive' // Không phân biệt hoa/thường (hỗ trợ PostgreSQL, MySQL tùy cấu hình)
          }
        },
        select: { id: true }
      });

      if (product) {
        matchedProductId = product.id;
      } else {
        // Bước B: Nếu không thấy, tìm trong bảng ProductAlias (tên khác từ nhà cung cấp)
        const alias = await prisma.productAlias.findFirst({
          where: {
            name: {
              equals: rawName,
              mode: 'insensitive'
            }
          },
          select: { productId: true }
        });

        if (alias) {
          matchedProductId = alias.productId;
        }
      }

      // 4. Tạo mới StockTransaction với productId đã dò được (hoặc null nếu chưa map được)
      await prisma.stockTransaction.create({
        data: {
          invoiceId: invoice.id,
          productId: matchedProductId, // Gán id tìm được từ Product hoặc ProductAlias
          type: invoice.type,
          productName: detail.ten,
          unit: detail.dvtinh,
          quantity: detail.sluong,
          unitPrice: detail.dgia,
          totalAmount: detail.thtien,
          transactionDate: invoice.tdlap
        }
      });

      const linkStatus = matchedProductId ? `(Đã liên kết Product: ${matchedProductId})` : `(Chưa map được sản phẩm)`;
      console.log(`+ Added product to stock: ${detail.ten} ${linkStatus}`);
    }

    console.log("Đồng bộ kho hoàn tất cho hóa đơn:", invoiceId);
  } catch (error) {
    console.error("Lỗi khi đồng bộ chi tiết hóa đơn vào kho:", error);
    throw error;
  }
}

/**
 * Quét toàn bộ các hóa đơn, kiểm tra và đồng bộ các sản phẩm chưa có trong StockTransaction
 */
async function syncAllUnsyncedInvoices() {
  console.log('Bắt đầu quá trình quét và đồng bộ hóa đơn vào kho...');

  try {
    // 1. Lấy tất cả các hóa đơn kèm theo chi tiết và danh sách giao dịch kho hiện tại
    const invoices = await prisma.invoice.findMany({
      include: {
        details: true,
        stockTransactions: true,
      },
    });

    let totalSyncedInvoices = 0;

    for (const invoice of invoices) {
      // 2. Kiểm tra xem hóa đơn này có dòng detail nào chưa nằm trong stockTransactions hay không
      // Dựa trên so sánh tên hàng, số lượng và đơn giá
      const hasUnsyncedDetails = invoice.details.some(detail => {
        const isSynced = invoice.stockTransactions.some(tx => 
          tx.productName === detail.ten && 
          tx.quantity === detail.sluong && 
          tx.unitPrice === detail.dgia
        );
        return !isSynced; // Nếu có ít nhất 1 dòng chưa được đồng bộ
      });

      // 3. Nếu có sản phẩm chưa đồng bộ, gọi lại hàm getInvoiceDetailById để xử lý
      if (hasUnsyncedDetails) {
        console.log(`\n--- Đang xử lý hóa đơn ID: ${invoice.id} (Ký hiệu: ${invoice.khhdon}, Số: ${invoice.shdon}) ---`);
        await addProductToStockByInvoiceId(invoice.id);
        totalSyncedInvoices++;
      }
    }

    console.log(`\n🎉 Hoàn tất quét toàn bộ hệ thống! Đã đồng bộ cho ${totalSyncedInvoices} hóa đơn cần cập nhật.`);
  } catch (error) {
    console.error('Lỗi trong quá trình đồng bộ hàng loạt hóa đơn:', error);
  }
}

/**
 * Xử lý các giao dịch kho INBOUND chưa liên kết mã:
 * - Kiểm tra trong Product hoặc ProductAlias.
 * - Nếu có -> Cập nhật productId tương ứng.
 * - Nếu chưa -> Tạo mới sản phẩm vào Product rồi cập nhật productId.
 */
async function processInboundUnlinkedStockTransactions() {
  console.log('Bắt đầu xử lý các giao dịch kho INBOUND chưa liên kết mã...');

  try {
    // 1. Chỉ lấy các giao dịch kho có type là INBOUND và chưa có productId
    const inboundUnlinkedTransactions = await prisma.stockTransaction.findMany({
      where: {
        type: 'INBOUND',
        productId: null
      },
      select: {
        id: true,
        productName: true,
        unit: true
      }
    });

    if (inboundUnlinkedTransactions.length === 0) {
      console.log('Không có giao dịch kho INBOUND nào cần liên kết hoặc tạo mới.');
      return;
    }

    console.log(`Tìm thấy ${inboundUnlinkedTransactions.length} giao dịch INBOUND chưa có mã sản phẩm.`);

    let linkedCount = 0;
    let createdCount = 0;

    for (const tx of inboundUnlinkedTransactions) {
      const rawName = tx.productName.trim();
      if (!rawName) continue;

      let matchedProductId = null;

      // Bước A: Thử tìm khớp chính xác với tên trong bảng Product
      const product = await prisma.product.findFirst({
        where: {
          name: {
            equals: rawName,
            mode: 'insensitive' // Không phân biệt hoa/thường
          }
        },
        select: { id: true }
      });

      if (product) {
        matchedProductId = product.id;
      } else {
        // Bước B: Nếu không thấy ở Product, tìm trong bảng ProductAlias
        const alias = await prisma.productAlias.findFirst({
          where: {
            name: {
              equals: rawName,
              mode: 'insensitive'
            }
          },
          select: { productId: true }
        });

        if (alias) {
          matchedProductId = alias.productId;
        }
      }

      // Bước C: Nếu vẫn không tìm thấy ở cả Product và ProductAlias -> Tiến hành tạo mới vào bảng Product
      if (!matchedProductId) {
        const newProduct = await prisma.product.create({
          data: {
            name: rawName,
            unit: tx.unit || null, // Lấy đơn vị từ giao dịch kho (nếu có)
          }
        });
        
        matchedProductId = newProduct.id;
        console.log(`+ [Tạo mới] Sản phẩm: "${rawName}" (ID: ${matchedProductId})`);
        createdCount++;
      } else {
        console.log(`✓ [Đã khớp] Sản phẩm: "${rawName}" (ID: ${matchedProductId})`);
        linkedCount++;
      }

      // Bước D: Cập nhật `productId` cho giao dịch kho
      await prisma.stockTransaction.update({
        where: { id: tx.id },
        data: { productId: matchedProductId }
      });
    }

    console.log(`\n🎉 Hoàn tất! Đã xử lý ${inboundUnlinkedTransactions.length} giao dịch INBOUND:`);
    console.log(`   - Khớp sẵn có (Product/Alias): ${linkedCount}`);
    console.log(`   - Tạo mới sản phẩm: ${createdCount}`);

  } catch (error) {
    console.error('Lỗi trong quá trình xử lý giao dịch INBOUND chưa liên kết:', error);
    throw error;
  }
}


(async () => {
  try {
    // const invoice = await getInvoiceByDetails('3200730390', 1, 'C26THT', 44);
    // console.log(invoice.id);
    // await getNewInvoices();

    // await BuildProductTable();
    // await BuildCombo();
    // await BuildProduct();
    // await BuildStock();
    // await StockLinked();

    // await recalculateStockBalance();
    // await UpdateRelationInvoices();

    // await inventory();

    // await getNewInvoices();
    // await inventory();
/*
    await mergeProducts('97a02583-7dd0-46c4-9707-12d82d4de526', [
      '6467809c-44d4-46d7-a513-4f36661259d1',
    ]);
*/

    // await debugBundleExports();

    // await addProductToStockByInvoiceId('63e866aa-3cba-4b23-ace7-04af6857af9c');

    // await syncAllUnsyncedInvoices();

    // await processInboundUnlinkedStockTransactions();


  } catch (error) {
    console.error('Lỗi khi chạy test:', error.message);
  } finally {
    await prisma.$disconnect(); // Nhớ ngắt kết nối Prisma sau khi test xong
  }
})();