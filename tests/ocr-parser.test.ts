import { describe, it, expect } from 'vitest';
import {
  stripNonAmountNoise,
  parseAmount,
  detectMerchant,
  detectCategoryName,
  parseTime,
  parseReceiptText,
  extractPaymentAccount
} from '$lib/ocr/parser';

describe('OCR 账单解析防混淆与自动归类', () => {
  it('微信支付截图：不被日期(2026-12-31)、时间、长单号和"支付方式：微信支付"干扰', () => {
    const text = `
      10:55
      账单详情
      瑞幸咖啡
      -18.90
      当前状态 支付成功
      商品 生椰拿铁 x1
      支付时间 2026-12-31 09:42:18
      支付方式 微信支付
      交易单号 4200002398202612319988776655
      商户单号 10000999888777
    `;
    const res = parseReceiptText(text);
    expect(res.amount).toBe('18.9');
    expect(res.merchant).toBe('瑞幸咖啡');
    expect(res.categoryName).toBe('餐饮');
    // 应优先取"支付时间"里的 09:42，而不是顶部状态栏的 10:55
    expect(res.time).toBe('2026-12-31T09:42');
  });

  it('支付宝账单：不把点号日期(2026.12.31)、尾号或余额误当成金额', () => {
    const text = `
      账单详情
      特来电充电桩
      -42.60
      付款方式 招商银行信用卡(尾号8848)
      创建时间 2026.12.31 20:15:00
      账户余额 1280.50
      订单号 20261231220014889900
    `;
    const res = parseReceiptText(text);
    expect(res.amount).toBe('42.6');
    expect(res.merchant).toBe('特来电充电桩');
    expect(res.categoryName).toBe('交通');
    expect(res.time).toBe('2026-12-31T20:15');
    // 付款方式行带入支付账户：银行简称+卡种+尾号
    expect(res.paymentAccount).toBe('招行信用卡·尾号8848');
  });

  it('美团外卖含满减和红包：精准取实付款，不被满减门槛(满30减12)和原价干扰', () => {
    const text = `
      订单详情
      美团外卖
      商品总价 ¥45.00
      店铺活动 满30减12
      美团红包 -5.00
      实付款 ¥28.00
      下单时间 2026-12-30 12:18:05
    `;
    const res = parseReceiptText(text);
    expect(res.amount).toBe('28');
    expect(res.categoryName).toBe('餐饮');
  });

  it('仅含日期、时间、订单号与电量百分比的噪声文本不会乱猜出金额', () => {
    const text = `
      98% 5G
      2026-12-31 11:20:30
      2026.12.31
      12月31日
      尾号 6688
      交易单号 4200001234567890
      v2.15
    `;
    expect(stripNonAmountNoise(text)).not.toContain('2026');
    expect(parseAmount(text)).toBe('');
  });

  it('修复单字陷阱词并提升高频品牌归类准确率', () => {
    // 原单字"房"曾把药房/健身房误判为住房
    expect(detectCategoryName('一心堂大药房\n支付方式 微信支付', '一心堂大药房')).toBe('医疗');
    expect(detectCategoryName('乐刻健身房月卡\n支付方式 支付宝', '乐刻健身房')).toBe('娱乐');
    // 高频日常品牌
    expect(detectCategoryName('霸王茶姬 伯牙绝弦', '霸王茶姬')).toBe('餐饮');
    expect(detectCategoryName('山姆会员商店采购', '山姆会员商店')).toBe('购物');
    expect(detectCategoryName('中国移动话费充值', '中国移动')).toBe('通讯');
    expect(detectCategoryName('京东自营订单', '京东')).toBe('购物');
  });

  it('支付账户提取：银行卡/平台/只有尾号/识别不到留空', () => {
    // 微信支付方式行直接是银行卡
    expect(extractPaymentAccount('账单详情\n楼下面馆\n-25.00\n支付方式 工商银行储蓄卡(1234)\n支付时间 2026-12-31 12:00:00'))
      .toBe('工行储蓄卡·尾号1234');
    // 支付宝经银行卡付款：卡信息比平台更具体，优先带卡
    expect(extractPaymentAccount('支付宝账单\n付款方式 建设银行信用卡 尾号6688'))
      .toBe('建行信用卡·尾号6688');
    // 卡号掩码形式
    expect(extractPaymentAccount('支付账户 招商银行\n卡号 **** **** **** 9012'))
      .toBe('招行卡·尾号9012');
    // 平台支付
    expect(extractPaymentAccount('瑞幸咖啡\n-18.90\n支付方式 微信支付')).toBe('微信支付');
    expect(extractPaymentAccount('付款方式 花呗')).toBe('花呗');
    expect(extractPaymentAccount('支付方式 云闪付')).toBe('云闪付');
    // 只有尾号、没有银行名
    expect(extractPaymentAccount('消费成功\n尾号5678卡消费56.00元')).toBe('银行卡·尾号5678');
    // 商户名里有银行但无尾号/卡种，不误判为支付卡
    expect(extractPaymentAccount('招商银行信用卡还款\n-2000.00\n支付方式 微信支付')).toBe('微信支付');
    // 识别不到留空不报错；现金券不误判现金
    expect(extractPaymentAccount('美团外卖\n实付款 ¥28.00\n现金券已抵扣')).toBe('');
    expect(extractPaymentAccount('')).toBe('');
  });

  it('仅有日期没有时分时也能正确回填日期', () => {
    expect(parseTime('开票日期 2026年12月25日')).toBe('2026-12-25T12:00');
    expect(detectMerchant('商户全称：四川华润燃气有限公司\n实缴金额：¥120.00')).toBe('四川华润燃气有限公司');
  });
});
