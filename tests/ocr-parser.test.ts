import { describe, it, expect } from 'vitest';
import {
  stripNonAmountNoise,
  parseAmount,
  detectMerchant,
  detectCategoryName,
  parseTime,
  parseReceiptText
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

  it('仅有日期没有时分时也能正确回填日期', () => {
    expect(parseTime('开票日期 2026年12月25日')).toBe('2026-12-25T12:00');
    expect(detectMerchant('商户全称：四川华润燃气有限公司\n实缴金额：¥120.00')).toBe('四川华润燃气有限公司');
  });
});
